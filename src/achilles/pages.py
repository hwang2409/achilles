from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import tempfile
import time
from contextlib import closing, contextmanager, nullcontext
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from .page_activation import ActivationError, ActivationGate
from .page_build import PageBuildError, atomic_private_write, build_page, effective_dependencies
from .page_data import PageData, PageDataError
from .page_package import FILE_PATH, validate_files
from .page_schedule import next_run
from .page_secrets import PageSecrets
from .page_secrets import create_table as create_page_secret_table
from .tools import TOOL_BUNDLE_SCHEMA, bundle_digest, canonical_bundle, validate_bundle
from .validation import ValidationError, validate_schema

_COLLECTION_KEY_PATTERN = TOOL_BUNDLE_SCHEMA["properties"]["implementation"]["properties"][
    "collection"
]["pattern"]

_EQUALITY_FILTER_SCHEMA = {
    "type": "object",
    "properties": {
        "field": {"type": "string", "pattern": _COLLECTION_KEY_PATTERN},
        "equals": {
            "type": ["string", "number", "boolean", "null"],
            "description": "Exact JSON scalar match. Null also matches a missing field.",
        },
    },
    "required": ["field", "equals"],
    "additionalProperties": False,
}

PAGE_PACKAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "source": {"type": "string", "minLength": 1},
        "dependencies": {"type": "object", "additionalProperties": {"type": "string"}},
    },
    "required": ["source", "dependencies"],
    "additionalProperties": False,
}
_VERSION_NUMBER = {"type": "integer", "minimum": 1}
RESTORE_VERSION_SCHEMA = {
    "type": "object",
    "properties": {
        "kind": {"enum": ["code", "tool"]},
        "name": {"type": "string", "description": "The tool name; required when kind is tool."},
        "version": _VERSION_NUMBER,
        "expected_version": _VERSION_NUMBER,
        "route": {"type": "string", "description": "Optional; must be this page's route."},
    },
    "required": ["kind", "version", "expected_version"],
    "additionalProperties": False,
}
_RESTORE_ARGS_SCHEMA = {
    "type": "object",
    "properties": {"version": _VERSION_NUMBER, "expected_version": _VERSION_NUMBER},
    "required": ["version", "expected_version"],
}
STALE_BUILD = "build started at revision"
REBUILD_RETRY_SECONDS = 60
FILES_SCHEMA = {"type": "object", "additionalProperties": {"type": "string"}}
READ_PAGE_FILE_SCHEMA = {
    "type": "object",
    "properties": {
        "path": {"type": "string", "pattern": FILE_PATH},
        "offset": {"type": "integer", "minimum": 0, "description": "First line, from 0."},
        "limit": {"type": "integer", "minimum": 1, "maximum": 2000},
    },
    "required": ["path"],
    "additionalProperties": False,
}
EDIT_PAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "path": {"type": "string", "pattern": FILE_PATH},
        "edits": {
            "type": "array",
            "minItems": 1,
            "items": {
                "type": "object",
                "properties": {
                    "old_string": {"type": "string", "minLength": 1},
                    "new_string": {"type": "string"},
                },
                "required": ["old_string", "new_string"],
                "additionalProperties": False,
            },
        },
        "expected_revision": {"type": "integer", "minimum": 1},
    },
    "required": ["path", "edits", "expected_revision"],
    "additionalProperties": False,
}
INSPECT_MAX_BYTES = 8 * 1024
DETAIL_SUGGESTION_RECORD_LIMIT = 200

# telemetry, accounts and connections are old app addresses: the web app redirects
# them under /settings, so they stay reserved and no page takes a bookmark of one.
_RESERVED_PAGE_ROUTE_SEGMENTS = (
    "chats",
    "pages",
    "agents",
    "sessions",
    "projects",
    "telemetry",
    "skills",
    "agent-profiles",
    "settings",
    "accounts",
    "mcp",
    "connections",
    "create",
    "api",
    "assets",
)

CREATE_PAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "route": {
            "type": "string",
            "pattern": (
                rf"^/(?!(?:{'|'.join(_RESERVED_PAGE_ROUTE_SEGMENTS)})(?:/|$))"
                r"(?:[a-z0-9][a-z0-9-]{0,62})"
                r"(?:/(?:[a-z0-9][a-z0-9-]{0,62})){0,7}$"
            ),
        },
        "title": {"type": "string", "minLength": 1},
        "package": PAGE_PACKAGE_SCHEMA,
        "tools": {"type": "array", "items": TOOL_BUNDLE_SCHEMA},
    },
    "required": ["route", "title"],
    "additionalProperties": False,
}

_MINIMAL_PAGE_SOURCE = """import { createRoot } from "react-dom/client";
function Page() { return <main />; }
createRoot(document.getElementById("root")!).render(<Page />);
"""


def bounded_inspect(value: dict[str, Any]) -> tuple[dict[str, Any], str]:
    result = json.loads(json.dumps(value))
    encoded = json.dumps(result, sort_keys=True, separators=(",", ":"))
    if len(encoded.encode()) <= INSPECT_MAX_BYTES:
        return result, encoded
    events = result.get("events")
    code = result.get("code")
    if isinstance(code, dict):
        code.pop("source", None)
        code.pop("lockfile", None)
        code.pop("warnings", None)
        code.pop("revisions", None)
        if events:
            code.pop("runtime_error", None)  # detail is in the timeline instead
    result["truncated"] = True
    encoded = json.dumps(result, sort_keys=True, separators=(",", ":"))
    candidate = result.get("candidate")
    # escaped non-ascii diagnostics can take up to 12 bytes per character
    while len(encoded.encode()) > INSPECT_MAX_BYTES and candidate and candidate["diagnostics"]:
        candidate["diagnostics"] = candidate["diagnostics"][: len(candidate["diagnostics"]) // 2]
        encoded = json.dumps(result, sort_keys=True, separators=(",", ":"))
    while len(encoded.encode()) > INSPECT_MAX_BYTES and events:
        if len(events) == 1 and len(events[0]["detail"]) > 2 * len(TRUNCATED):
            detail = events[0]["detail"]
            events[0]["detail"] = detail[: len(detail) // 2] + TRUNCATED
        else:
            events.pop()
        encoded = json.dumps(result, sort_keys=True, separators=(",", ":"))
    if len(encoded.encode()) > INSPECT_MAX_BYTES:
        raise ValidationError("", f"inspectable page <= {INSPECT_MAX_BYTES} bytes", "too_large")
    return result, encoded


def _build_report(built: dict[str, Any]) -> str:
    """What inspect_page reports about a build besides versions and size."""
    return json.dumps(
        {
            "install_scripts": built.get("install_scripts", []),
            "warnings": built.get("warnings", []),
        }
    )


_NO_CODE_HINT = "this page has no code yet; write it with write_page."


def _page_files(row: sqlite3.Row) -> dict[str, str]:
    """A code revision as the files an agent reads and edits."""
    if row["files"] is not None:
        return json.loads(row["files"])
    package = {"dependencies": json.loads(row["dependencies"])}
    return {
        "src/Page.tsx": row["source"],
        "package.json": json.dumps(package, indent=2, sort_keys=True) + "\n",
    }


def page_manifest(code) -> dict[str, Any]:
    if code["files"] is None:
        return {"format_version": 1, "client": "src/Page.tsx"}
    return json.loads(json.loads(code["files"])["page.json"])


_CANDIDATE_DIAGNOSTICS_CHARS = 2000


def _file_sizes(row: sqlite3.Row) -> list[dict[str, Any]]:
    return [{"path": path, "bytes": len(text.encode())} for path, text in _page_files(row).items()]


def validate_page_route(route: str) -> None:
    validate_schema(route, CREATE_PAGE_SCHEMA["properties"]["route"], "/route")


def edits_own_page(page: sqlite3.Row) -> bool:
    """A page's own chat may rewrite and restore that page's code; the home chat needs create
    mode for that, and creating pages or tools always needs it."""
    return page["id"] != "home" or bool(page["create_mode"])


class ChatChanged(Exception):
    """A compare-and-set chat write found the row changed since the writer read it."""


def _contains(query: str) -> str:
    """A LIKE pattern (with ESCAPE '\\') matching text that contains `query` literally."""
    escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def now() -> str:
    return datetime.now(UTC).isoformat()


CHAT_PURPOSES = ("chat", "page_build")


def chat_row(row) -> dict[str, Any]:
    return {
        **dict(row),
        "titled_by_user": bool(row["titled_by_user"]),
        "message_sent": bool(row["message_sent"]),
        "from_pane": bool(row["from_pane"]),
    }


def ensure_column(conn, table: str, column: str, ddl: str, backfill: str | None = None) -> None:
    conn.execute("BEGIN IMMEDIATE")
    try:
        columns = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if column not in columns:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")
            if backfill is not None:
                conn.execute(backfill)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


def unknown_field_hint(
    source: str, field: str, fields: set[str], suggestion: str | None = None
) -> str:
    listed = ", ".join(sorted(fields)) or "(none)"
    hint = f"Use a field from {source}. Unknown field: {field}. Fields: {listed}."
    if suggestion is not None:
        hint += f" Did you mean {suggestion}?"
    return hint


def _collection_fields(bundles: list[dict[str, Any]]) -> dict[str, set[str]]:
    fields: dict[str, set[str]] = {}
    for bundle in bundles:
        implementation = bundle["implementation"]
        fields.setdefault(implementation["collection"], set()).update(
            implementation["data_schema"].get("properties", {})
        )
    return fields


def _missing_update_note(bundles: list[dict[str, Any]]) -> str | None:
    operations: dict[str, set[str]] = {}
    for bundle in bundles:
        implementation = bundle["implementation"]
        operations.setdefault(implementation["collection"], set()).add(implementation["operation"])
    missing = sorted(
        collection
        for collection, collection_operations in operations.items()
        if "insert" in collection_operations and "update" not in collection_operations
    )
    if not missing:
        return None
    return " ".join(
        f"collection {collection} has no update tool; rows cannot be changed after insert"
        for collection in missing
    )


def _json_scalar_match(
    field: str, value: str | int | float | bool | None
) -> tuple[str, tuple[Any, ...]]:
    path = f'$."{field}"'
    if value is None:
        value_type = "null"
    elif isinstance(value, bool):
        value_type = "boolean"
    elif isinstance(value, (int, float)):
        value_type = "number"
    else:
        value_type = "text"
    return (
        "json_extract(document, ?) IS json_extract(?, '$') "
        "AND CASE COALESCE(json_type(document, ?), 'null') "
        "WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' "
        "WHEN 'integer' THEN 'number' WHEN 'real' THEN 'number' "
        "ELSE COALESCE(json_type(document, ?), 'null') END = ?",
        (path, json.dumps(value), path, path, value_type),
    )


def validate_record_filter(value: Any) -> dict[str, Any]:
    validate_schema(value, _EQUALITY_FILTER_SCHEMA)
    return value


def _same_json_scalar(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left == right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    return type(left) is type(right) and left == right


def _suggest_filter_field(
    db: sqlite3.Connection,
    page_id: str,
    collection: str,
    field: str,
    expected: Any,
    collection_fields: set[str],
) -> str | None:
    # shortcut: suggestions inspect the newest 200 records, raise the cap only with evidence.
    rows = db.execute(
        "SELECT document FROM page_record WHERE page_id=? AND collection=? "
        "ORDER BY created_at DESC, rowid DESC LIMIT ?",
        (page_id, collection, DETAIL_SUGGESTION_RECORD_LIMIT),
    ).fetchall()
    documents = [json.loads(row[0]) for row in rows]
    candidate_fields = set(collection_fields)
    for document in documents:
        candidate_fields.update(document)
    return next(
        (
            candidate
            for candidate in sorted(candidate_fields - {field})
            if any(
                candidate in document and _same_json_scalar(document[candidate], expected)
                for document in documents
            )
        ),
        None,
    )


INSTRUCTIONS_MAX_BYTES = 64 * 1024


class InstructionsRefused(Exception):
    """The page's AGENTS.md is not a plain file inside its workspace, or is not editable text."""


class InstructionsChanged(InstructionsRefused):
    """AGENTS.md is not the version the editor loaded: the page's agent (say) wrote it since."""


class RecordExists(Exception):
    """An insert named a record_id this collection already has."""


class _RouteTaken(Exception):
    """A concurrent create_page committed the same route first."""


def block_model_backup(database: Path) -> Path:
    """Where the v1-v3 migration saves the database with the old block layouts."""
    return Path(str(database) + ".pre-block-model-v3.backup")


def archive_backup(database: Path) -> Path:
    """Where the v4 -> v5 migration (page.archived_at) saves the v4 database."""
    return Path(str(database) + ".pre-archive-v4.backup")


def _backup_once(db: sqlite3.Connection, backup: Path) -> None:
    """Copy the database to `backup` unless it exists, atomically, before a migration writes."""
    if backup.exists():
        return
    # a unique name per process, so two first opens cannot collide on one temporary file
    fd, temporary = tempfile.mkstemp(prefix=f".{backup.name}.", suffix=".tmp", dir=backup.parent)
    os.close(fd)
    created = False
    try:
        destination = sqlite3.connect(temporary)
        try:
            db.backup(destination)
        finally:
            destination.close()
        # link, never replace: a racing first open may already have migrated, and its
        # copy would overwrite the real old-version backup with a migrated one
        os.link(temporary, backup)
        created = True
    except FileExistsError:
        pass
    finally:
        Path(temporary).unlink(missing_ok=True)
    if created:
        directory = os.open(backup.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        print(f"Achilles database backup: {backup}")


def _drop_block_model(db: sqlite3.Connection, database: Path) -> None:
    """Migrate v1-v3 to v4: back up the database once, then drop the block layout model."""
    _backup_once(db, block_model_backup(database))
    db.execute("BEGIN IMMEDIATE")
    # a racing open may have migrated past v4 already
    if db.execute("PRAGMA user_version").fetchone()[0] in (1, 2, 3):
        if "active_layout_version" in {row[1] for row in db.execute("PRAGMA table_info(page)")}:
            db.execute("ALTER TABLE page DROP COLUMN active_layout_version")
        db.execute("DROP TABLE IF EXISTS layout_version")
        db.execute("PRAGMA user_version = 4")
    db.commit()


def _add_archived_at(db: sqlite3.Connection, database: Path) -> None:
    """Migrate v4 to v5: back up the database once, then add page.archived_at."""
    _backup_once(db, archive_backup(database))
    db.execute("BEGIN IMMEDIATE")
    if db.execute("PRAGMA user_version").fetchone()[0] == 4:
        if "archived_at" not in {row[1] for row in db.execute("PRAGMA table_info(page)")}:
            db.execute("ALTER TABLE page ADD COLUMN archived_at TEXT")
        db.execute("PRAGMA user_version = 5")
    db.commit()


def _create_page_event_table(db: sqlite3.Connection) -> None:
    db.execute("""
        CREATE TABLE IF NOT EXISTS page_event (
          id INTEGER PRIMARY KEY AUTOINCREMENT, page_id TEXT NOT NULL REFERENCES page(id),
          revision INTEGER, kind TEXT NOT NULL CHECK(length(kind) BETWEEN 1 AND 40),
          state TEXT NOT NULL CHECK(state IN ('ok','error','info')), created_at TEXT NOT NULL,
          trace_id TEXT, summary TEXT NOT NULL, detail TEXT NOT NULL
        )
    """)
    db.execute("CREATE INDEX IF NOT EXISTS page_event_page_id ON page_event(page_id, id)")


def _add_page_events(db: sqlite3.Connection, database: Path) -> None:
    """Migrate v5 to v6: back up the database once, then add the page timeline."""
    _backup_once(db, Path(str(database) + ".pre-page-events-v5.backup"))
    db.execute("BEGIN IMMEDIATE")
    if db.execute("PRAGMA user_version").fetchone()[0] == 5:
        _create_page_event_table(db)
        db.execute("PRAGMA user_version = 6")
    db.commit()


@contextmanager
def _activation(gate: ActivationGate, page_id: str):
    try:
        with gate.activate(page_id):
            yield
    except ActivationError as exc:
        raise ValidationError(
            "/revision",
            "an idle page activation gate",
            str(exc),
            current={"trace_id": secrets.token_hex(16)},
        ) from None


def _add_page_packages(db: sqlite3.Connection, database: Path) -> None:
    _backup_once(db, Path(str(database) + ".pre-page-packages-v6.backup"))
    db.execute("BEGIN IMMEDIATE")
    if db.execute("PRAGMA user_version").fetchone()[0] == 6:
        columns = {row[1] for row in db.execute("PRAGMA table_info(code_revision)")}
        for column in ("files", "server_digest"):
            if column not in columns:
                db.execute(f"ALTER TABLE code_revision ADD COLUMN {column} TEXT")
        db.execute("PRAGMA user_version = 7")
    db.commit()


PAGE_EVENT_LIMIT = 100
# each failing job's newest finished run (a failed one); format `page` with the page id SQL
FAILING_RUNS_SQL = (
    "SELECT id FROM (SELECT id, status, row_number() OVER "
    "(PARTITION BY name ORDER BY created_at DESC,id DESC) n FROM page_job "
    "WHERE page_id={page} AND status IN ('succeeded','failed')) WHERE n=1 AND status='failed'"
)
# the number of failing jobs; `p` is the page row
FAILING_JOBS_SQL = f"(SELECT COUNT(*) FROM ({FAILING_RUNS_SQL.format(page='p.id')}))"
PAGE_EVENT_DETAIL_CHARS = 4000
TRUNCATED = "… [truncated]"


def _add_page_secrets(db: sqlite3.Connection, database: Path) -> None:
    _backup_once(db, Path(str(database) + ".pre-page-secrets-v10.backup"))
    db.execute("BEGIN IMMEDIATE")
    if db.execute("PRAGMA user_version").fetchone()[0] == 10:
        create_page_secret_table(db)
        db.execute("PRAGMA user_version = 11")
    db.commit()


def create_page_webhook_tables(db: sqlite3.Connection) -> None:
    # execute, not executescript: executescript would commit the caller's migration transaction
    db.execute("""
        CREATE TABLE IF NOT EXISTS page_webhook (
          page_id TEXT NOT NULL REFERENCES page(id), name TEXT NOT NULL, job TEXT NOT NULL,
          public_id TEXT NOT NULL UNIQUE, delivery_id_header TEXT, token_hash BLOB,
          last_received_at TEXT, last_receipt_id TEXT,
          PRIMARY KEY(page_id,name)
        )
    """)
    db.execute("""
        CREATE TABLE IF NOT EXISTS page_webhook_delivery (
          public_id TEXT NOT NULL REFERENCES page_webhook(public_id) ON DELETE CASCADE,
          delivery_hash BLOB NOT NULL, receipt_id TEXT NOT NULL REFERENCES page_job(id),
          PRIMARY KEY(public_id,delivery_hash)
        )
    """)


def _add_page_webhooks(db: sqlite3.Connection, database: Path) -> None:
    _backup_once(db, Path(str(database) + ".pre-page-webhooks-v11.backup"))
    db.execute("BEGIN IMMEDIATE")
    if db.execute("PRAGMA user_version").fetchone()[0] == 11:
        create_page_webhook_tables(db)
        db.execute("PRAGMA user_version = 12")
    db.commit()


def append_page_event(
    db: sqlite3.Connection,
    page_id: str,
    revision: int | None,
    *,
    kind: str,
    state: Literal["ok", "error", "info"],
    summary: str,
    detail: str = "",
    trace_id: str | None = None,
) -> None:
    """Append and prune in the caller's write transaction. Never pass raw payloads or secrets."""
    # Keep diagnostic text, but not credentials in explicit bearer headers or URL userinfo.
    detail = re.sub(r"(?i)(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]+", r"\1[redacted]", detail)
    detail = re.sub(r"(?i)(https?://)[^/\s@]+@", r"\1[redacted]@", detail)
    if len(detail) > PAGE_EVENT_DETAIL_CHARS:
        detail = detail[: PAGE_EVENT_DETAIL_CHARS - len(TRUNCATED)] + TRUNCATED
    db.execute(
        "INSERT INTO page_event(page_id,revision,kind,state,created_at,trace_id,summary,detail) "
        "VALUES(?,?,?,?,?,?,?,?)",
        (page_id, revision, kind, state, datetime.now(UTC).isoformat(), trace_id, summary, detail),
    )
    db.execute(
        "DELETE FROM page_event WHERE page_id=? AND id <= ("
        "SELECT id FROM page_event WHERE page_id=? ORDER BY id DESC LIMIT 1 OFFSET ?) ",
        (page_id, page_id, PAGE_EVENT_LIMIT),
    )


def _recent_page_events(db, page_id: str, limit: int) -> list[dict[str, Any]]:
    return [
        dict(row)
        for row in db.execute(
            "SELECT * FROM page_event WHERE page_id=? ORDER BY id DESC LIMIT ?", (page_id, limit)
        )
    ]


PageStoreError = sqlite3.Error


class PageStore:
    def __init__(self, root: Path, *, clock=time.time):
        self.clock = clock
        self.root = root
        self.activation = ActivationGate()
        self.data = PageData(root, self.activation)
        self.secrets = PageSecrets(root)
        self._failed_rebuilds: dict[tuple[str, str], float] = {}
        for directory in (root, root / "pages", root / "bundles", root / "credentials"):
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            directory.chmod(0o700)
        self._database = root / "achilles.sqlite3"
        self.block_model_backup = block_model_backup(self._database)
        db = self._connect()
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version not in range(13):
            db.close()
            raise RuntimeError(f"unsupported Achilles database version: {version}")
        if version in (1, 2, 3):
            # the v3 backup already holds everything; archived_at is added below with the rest
            _drop_block_model(db, self._database)
        elif version == 4:
            _add_archived_at(db, self._database)
        if db.execute("PRAGMA user_version").fetchone()[0] == 5:
            _add_page_events(db, self._database)
        if db.execute("PRAGMA user_version").fetchone()[0] == 6:
            _add_page_packages(db, self._database)
        if db.execute("PRAGMA user_version").fetchone()[0] == 7:
            _backup_once(db, Path(str(self._database) + ".pre-page-sql-v7.backup"))
        if version == 10:
            _add_page_secrets(db, self._database)
        if version == 8:
            _backup_once(db, Path(str(self._database) + ".pre-page-jobs-v8.backup"))
        if version == 9:
            _backup_once(db, Path(str(self._database) + ".pre-page-schedules-v9.backup"))
        if db.execute("PRAGMA user_version").fetchone()[0] == 11:
            _add_page_webhooks(db, self._database)
        db.executescript("""
        CREATE TABLE IF NOT EXISTS activation_intent (
          page_id TEXT PRIMARY KEY REFERENCES page(id), old_revision INTEGER,
          candidate_revision INTEGER NOT NULL, migrations TEXT NOT NULL, baseline TEXT NOT NULL,
          snapshot TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase='prepared')
        );
        CREATE TABLE IF NOT EXISTS page_job (
          id TEXT PRIMARY KEY, page_id TEXT NOT NULL, pinned_revision INTEGER NOT NULL,
          name TEXT NOT NULL, input TEXT NOT NULL, idempotency_key TEXT,
          status TEXT NOT NULL
            CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
          attempt INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
          available_at REAL NOT NULL, lease_owner TEXT, lease_expires_at REAL,
          trace_id TEXT NOT NULL, output TEXT, error TEXT, message TEXT,
          logs TEXT NOT NULL DEFAULT '',
          created_at REAL NOT NULL, updated_at REAL NOT NULL,
          FOREIGN KEY(page_id,pinned_revision) REFERENCES code_revision(page_id,version),
          UNIQUE(page_id,name,idempotency_key)
        );
        CREATE INDEX IF NOT EXISTS page_job_ready ON page_job(status,available_at,id);
        CREATE INDEX IF NOT EXISTS page_job_recent ON page_job(page_id,created_at DESC,id);
        CREATE TABLE IF NOT EXISTS page_schedule (
          page_id TEXT NOT NULL REFERENCES page(id), name TEXT NOT NULL, job TEXT NOT NULL,
          interval_seconds INTEGER, cron TEXT, timezone TEXT,
          enabled INTEGER NOT NULL, last_run_at REAL, next_run_at REAL, error TEXT,
          PRIMARY KEY(page_id,name)
        );
        CREATE INDEX IF NOT EXISTS page_schedule_due ON page_schedule(next_run_at) WHERE enabled=1;
        CREATE TABLE IF NOT EXISTS page (
          id TEXT PRIMARY KEY, route TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
          zeta_session_id TEXT, active_code_revision INTEGER,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          create_mode INTEGER NOT NULL DEFAULT 0, credential_hash TEXT,
          created_by_page_id TEXT REFERENCES page(id), archived_at TEXT
        );
        CREATE TABLE IF NOT EXISTS code_revision (
          page_id TEXT NOT NULL REFERENCES page(id), version INTEGER NOT NULL,
          source TEXT NOT NULL, dependencies TEXT NOT NULL,
          files TEXT, server_digest TEXT,
          resolved_dependencies TEXT NOT NULL DEFAULT '{}', lockfile TEXT NOT NULL DEFAULT '',
          build_report TEXT NOT NULL DEFAULT '{}',
          digest TEXT, artifact_size INTEGER, diagnostics TEXT, runtime_error TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY(page_id, version)
        );
        CREATE TABLE IF NOT EXISTS audit (
          id INTEGER PRIMARY KEY, page_id TEXT NOT NULL REFERENCES page(id),
          action TEXT NOT NULL, version_digest TEXT, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tool (
          id TEXT PRIMARY KEY, owner_page_id TEXT NOT NULL REFERENCES page(id),
          name TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(owner_page_id, name)
        );
        CREATE TABLE IF NOT EXISTS tool_version (
          tool_id TEXT NOT NULL REFERENCES tool(id), version INTEGER NOT NULL,
          digest TEXT NOT NULL, bundle TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY(tool_id, version)
        );
        CREATE TABLE IF NOT EXISTS page_tool (
          page_id TEXT NOT NULL REFERENCES page(id), tool_id TEXT NOT NULL REFERENCES tool(id),
          active_version INTEGER NOT NULL, assigned_at TEXT NOT NULL,
          PRIMARY KEY(page_id, tool_id)
        );
        CREATE TABLE IF NOT EXISTS page_record (
          page_id TEXT NOT NULL REFERENCES page(id), collection TEXT NOT NULL,
          record_id TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
          document TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY(page_id, collection, record_id)
        );
        CREATE TABLE IF NOT EXISTS chat (
          session_id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES page(id),
          title TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_state TEXT
        );
        CREATE INDEX IF NOT EXISTS chat_updated_at ON chat(updated_at DESC);
        CREATE INDEX IF NOT EXISTS chat_page_updated_at ON chat(page_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS audit_page_digest ON audit(page_id, version_digest);
        """)
        _create_page_event_table(db)
        columns = {row[1] for row in db.execute("PRAGMA table_info(page)")}
        if "create_mode" not in columns:
            db.execute("ALTER TABLE page ADD COLUMN create_mode INTEGER NOT NULL DEFAULT 0")
        if "credential_hash" not in columns:
            db.execute("ALTER TABLE page ADD COLUMN credential_hash TEXT")
        ensure_column(db, "page", "created_by_page_id", "TEXT REFERENCES page(id)")
        ensure_column(db, "page", "active_code_revision", "INTEGER")
        ensure_column(db, "page", "archived_at", "TEXT")
        ensure_column(db, "code_revision", "resolved_dependencies", "TEXT NOT NULL DEFAULT '{}'")
        ensure_column(db, "code_revision", "lockfile", "TEXT NOT NULL DEFAULT ''")
        ensure_column(db, "code_revision", "build_report", "TEXT NOT NULL DEFAULT '{}'")
        # Versions below v4 already have their own backup and skip the intermediate migrations.
        ensure_column(db, "code_revision", "files", "TEXT")
        ensure_column(db, "code_revision", "server_digest", "TEXT")
        ensure_column(db, "page_record", "revision", "INTEGER NOT NULL DEFAULT 1")
        ensure_column(db, "chat", "purpose", "TEXT NOT NULL DEFAULT 'chat'")
        ensure_column(db, "chat", "titled_by_user", "INTEGER NOT NULL DEFAULT 0")
        ensure_column(db, "chat", "message_sent", "INTEGER NOT NULL DEFAULT 1")
        # a chat made by a page's own pane: the pane shows only these. Before this column only home
        # took plain chats (New chat), so every other page's chat came from its pane.
        ensure_column(
            db,
            "chat",
            "from_pane",
            "INTEGER NOT NULL DEFAULT 0",
            "UPDATE chat SET from_pane=1 WHERE page_id<>'home' AND purpose='chat'",
        )
        # the compare-and-set key of last_state: every state write adds 1 (updated_at moves only
        # on a user send, so it cannot tell two writes of the same state apart)
        ensure_column(db, "chat", "state_version", "INTEGER NOT NULL DEFAULT 0")
        # archive hides a chat from the Chats list and search; the zeta session is not touched
        ensure_column(db, "chat", "archived_at", "TEXT")
        ensure_column(
            db,
            "chat",
            "first_title",
            "TEXT",
            "UPDATE chat SET first_title=title WHERE NOT titled_by_user",
        )
        ensure_column(db, "audit", "actor", "TEXT")
        ensure_column(db, "audit", "record_id", "TEXT")
        ensure_column(db, "page_job", "message", "TEXT")
        stamp = now()
        db.execute(
            "INSERT OR IGNORE INTO page(id,route,title,created_at,updated_at) VALUES ('home','/','home',?,?)",  # noqa: E501
            (stamp, stamp),
        )
        db.execute(
            "INSERT OR IGNORE INTO chat(session_id,page_id,created_at,updated_at,from_pane) SELECT zeta_session_id,id,created_at,updated_at,id<>'home' FROM page WHERE zeta_session_id IS NOT NULL"  # noqa: E501
        )
        if version < 10:
            db.execute("PRAGMA user_version = 10")
        if version == 0:
            create_page_secret_table(db)
            create_page_webhook_tables(db)
            db.execute("PRAGMA user_version = 12")
        db.commit()
        if 0 < version < 10:
            _add_page_secrets(db, self._database)
            _add_page_webhooks(db, self._database)
        db.close()
        self._chmod_db()
        self.ensure_credential("home")
        workspace = self.root / "pages" / "home" / "workspace"
        workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
        workspace.chmod(0o700)

    @staticmethod
    def _migrations(files):
        return (
            {path: files[path] for path in json.loads(files["page.json"]).get("migrations", [])}
            if files
            else {}
        )

    def _promote(self, db, page_id, old, candidate):
        result = db.execute(
            "UPDATE page SET active_code_revision=?,updated_at=? "
            "WHERE id=? AND active_code_revision IS ?",
            (candidate, now(), page_id, old),
        )
        if result.rowcount != 1:
            raise PageDataError("activation_revision_changed")
        code = db.execute(
            "SELECT files FROM code_revision WHERE page_id=? AND version=?", (page_id, candidate)
        ).fetchone()
        existing = {
            row["name"]: row
            for row in db.execute("SELECT * FROM page_schedule WHERE page_id=?", (page_id,))
        }
        stamp = self.clock()
        manifest = page_manifest(code)
        for declaration in manifest.get("schedules", []):
            name = declaration["name"]
            previous = existing.pop(name, None)
            cadence = {
                key: declaration.get(key) for key in ("interval_seconds", "cron", "timezone")
            }
            error = previous["error"] if previous else None
            if (
                previous
                and previous["enabled"]
                and all(previous[key] == value for key, value in cadence.items())
            ):
                due = previous["next_run_at"]
            else:
                last = previous["last_run_at"] if previous else None
                try:
                    due = next_run(cadence, max(stamp, last) if last is not None else stamp)
                except Exception:
                    # An old revision may name a zone this host no longer has; restore it disabled.
                    due, error = None, "schedule_invalid"
            db.execute(
                "INSERT INTO page_schedule "
                "(page_id,name,job,interval_seconds,cron,timezone,enabled,next_run_at,error) "
                "VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(page_id,name) DO UPDATE SET "
                "job=excluded.job,interval_seconds=excluded.interval_seconds,cron=excluded.cron,"
                "timezone=excluded.timezone,enabled=excluded.enabled,"
                "next_run_at=excluded.next_run_at,error=excluded.error",
                (page_id, name, declaration["job"], *cadence.values(), due is not None, due, error),
            )
        db.executemany(
            "UPDATE page_schedule SET enabled=0 WHERE page_id=? AND name=? AND enabled=1",
            ((page_id, name) for name in existing),
        )
        self._sync_webhooks(db, page_id, manifest.get("webhooks", {}))

    def _sync_webhooks(self, db, page_id, declarations):
        for row in db.execute(
            "SELECT name,job,delivery_id_header FROM page_webhook WHERE page_id=?", (page_id,)
        ).fetchall():
            hook = declarations.get(row["name"])
            if hook is None or (hook["job"], hook.get("delivery_id_header")) != (
                row["job"],
                row["delivery_id_header"],
            ):
                db.execute(
                    "DELETE FROM page_webhook WHERE page_id=? AND name=?", (page_id, row["name"])
                )
        for name, hook in declarations.items():
            db.execute(
                "INSERT INTO page_webhook (page_id,name,job,public_id,delivery_id_header) "
                "VALUES (?,?,?,?,?) ON CONFLICT(page_id,name) DO NOTHING",
                (page_id, name, hook["job"], secrets.token_hex(16), hook.get("delivery_id_header")),
            )

    def _prepare_activation(self, page_id, old, candidate, migrations):
        snapshot = secrets.token_hex(16)
        baseline, pending = self.data.snapshot(page_id, snapshot, migrations)
        if not pending:
            with self.transaction() as db:
                self._promote(db, page_id, old, candidate)
            return
        digests = self.data.digests(migrations)
        with self.transaction() as db:
            active = db.execute(
                "SELECT active_code_revision FROM page WHERE id=?", (page_id,)
            ).fetchone()[0]
            if active != old:
                raise PageDataError("activation_revision_changed")
            db.execute(
                "INSERT INTO activation_intent VALUES(?,?,?,?,?,?,'prepared')",
                (page_id, old, candidate, json.dumps(digests), json.dumps(baseline), snapshot),
            )
            intent = db.execute(
                "SELECT * FROM activation_intent WHERE page_id=?", (page_id,)
            ).fetchone()
        try:
            self.data.apply(page_id, migrations, pending)
        except PageDataError:
            self._recover_activation(intent)
            raise
        try:
            self._finish_activation(intent, "activation_promoted")
        except (PageDataError, sqlite3.Error):
            self.activation.block(page_id)
            raise PageDataError("activation_recovery_required") from None

    def _finish_activation(self, intent, outcome):
        page_id, old, candidate = (
            intent[key] for key in ("page_id", "old_revision", "candidate_revision")
        )
        with self.transaction() as db:
            current = db.execute(
                "SELECT * FROM activation_intent WHERE page_id=?", (page_id,)
            ).fetchone()
            active = db.execute(
                "SELECT active_code_revision FROM page WHERE id=?", (page_id,)
            ).fetchone()[0]
            if current != intent or active != old:
                raise PageDataError("activation_intent_changed")
            if outcome == "activation_promoted":
                self._promote(db, page_id, old, candidate)
            else:
                db.execute(
                    "UPDATE code_revision SET diagnostics=? WHERE page_id=? AND version=?",
                    (outcome, page_id, candidate),
                )
            db.execute("DELETE FROM activation_intent WHERE page_id=?", (page_id,))
            append_page_event(
                db,
                page_id,
                candidate,
                kind="activation",
                state="ok" if outcome == "activation_promoted" else "error",
                summary=outcome,
            )

    def _recover_activation(self, intent):
        page_id = intent["page_id"]
        baseline = json.loads(intent["baseline"])
        expected = {**baseline, **json.loads(intent["migrations"])}
        try:
            ledger = self.data.ledger(page_id)
            if ledger == expected:
                outcome = "activation_promoted"
            elif ledger == baseline:
                outcome = "activation_rolled_back"
            else:
                self.data.restore_snapshot(page_id, intent["snapshot"], baseline)
                outcome = "activation_snapshot_restored"
            self._finish_activation(intent, outcome)
        except (PageDataError, sqlite3.Error):
            self.activation.block(page_id)
            with self.transaction() as db:
                append_page_event(
                    db,
                    page_id,
                    intent["candidate_revision"],
                    kind="activation",
                    state="error",
                    summary="activation_recovery_required",
                    detail="operator action required; page admission is closed",
                )
            raise PageDataError("activation_recovery_required") from None

    @contextmanager
    def serve_lock(self):
        # Activation recovery and the runner sweep must never touch a live peer.
        fd = os.open(self.root / ".page-store.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError("Achilles home is already being served") from None
            yield
        finally:
            os.close(fd)

    def recover_activations(self):
        with closing(self._connect()) as db:
            intents = db.execute("SELECT * FROM activation_intent").fetchall()
        for intent in intents:
            with self.activation.activate(intent["page_id"]):
                try:
                    self._recover_activation(intent)
                except PageDataError:
                    # Keep only the affected page closed; the durable event reports operator action.
                    pass

    @staticmethod
    def _migration_error(exc):
        location = exc.migration or "page database"
        if exc.statement_index is not None:
            location += f" (statement {exc.statement_index})"
        return f"{exc.code}: {location}"

    def _activate_migrations(self, page_id, old, candidate, migrations, trace):
        try:
            self._prepare_activation(page_id, old, candidate, migrations)
        except (PageDataError, sqlite3.Error) as exc:
            if isinstance(exc, sqlite3.Error):
                # A failed control DB commit may have left an intent. Require restart to decide.
                self.activation.block(page_id)
                exc = PageDataError("activation_recovery_required")
            with self.transaction() as db:
                detail = self._migration_error(exc)
                db.execute(
                    "UPDATE code_revision SET diagnostics=? WHERE page_id=? AND version=?",
                    (detail, page_id, candidate),
                )
                append_page_event(
                    db,
                    page_id,
                    candidate,
                    kind="activation",
                    state="error",
                    summary=exc.code,
                    trace_id=trace,
                    detail=detail,
                )
            raise ValidationError(
                "/files",
                "valid page migrations",
                exc.code,
                detail,
                {"revision": candidate, "trace_id": trace},
            ) from None

    def _connect(self):
        connection = sqlite3.connect(self._database, timeout=5)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA busy_timeout=5000")
        return connection

    @contextmanager
    def transaction(self):
        db = self._connect()
        try:
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def _chmod_db(self):
        for path in (
            self._database,
            Path(str(self._database) + "-wal"),
            Path(str(self._database) + "-shm"),
        ):
            if path.exists():
                path.chmod(0o600)

    def ensure_credential(self, page_id: str) -> str:
        with self.transaction() as db:
            row = db.execute("SELECT credential_hash FROM page WHERE id=?", (page_id,)).fetchone()
            if row is None:
                raise KeyError(page_id)
            path = self.root / "credentials" / page_id
            if row["credential_hash"] and path.exists():
                return path.read_text().strip()
            token = secrets.token_urlsafe(32)
            digest = hashlib.sha256(token.encode()).hexdigest()
            db.execute("UPDATE page SET credential_hash=? WHERE id=?", (digest, page_id))
            atomic_private_write(path, token.encode())
            return token

    def authenticate(self, token: str) -> sqlite3.Row | None:
        with self._connect() as db:
            return db.execute(
                "SELECT * FROM page WHERE credential_hash=?",
                (hashlib.sha256(token.encode()).hexdigest(),),
            ).fetchone()

    def _instructions_path(self, page_id: str) -> Path:
        with self._connect() as db:
            if db.execute("SELECT 1 FROM page WHERE id=?", (page_id,)).fetchone() is None:
                raise KeyError(page_id)
        workspace = self.root / "pages" / page_id / "workspace"
        # a symlink anywhere below the home would let a write land outside it
        if workspace.resolve() != self.root.resolve() / "pages" / page_id / "workspace":
            raise InstructionsRefused("the page workspace is not inside the achilles home")
        path = workspace / "AGENTS.md"
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise InstructionsRefused("AGENTS.md is not a plain file")
        return path

    def instructions(self, page_id: str) -> dict[str, Any]:
        """The page workspace's AGENTS.md as it is on disk now: the page's agent may edit it too.

        etag: sha256 of the file bytes, None when there is no file. a save names it as its base.
        """
        path = self._instructions_path(page_id)
        try:
            # O_NONBLOCK: a FIFO swapped in after the checks must not hang the worker thread on open
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {"text": "", "exists": False, "updated_at": None, "etag": None}
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode):
                raise InstructionsRefused("AGENTS.md is not a plain file")
            raw = stream.read(INSTRUCTIONS_MAX_BYTES + 1)
        if len(raw) > INSTRUCTIONS_MAX_BYTES:
            raise InstructionsRefused(f"AGENTS.md is larger than {INSTRUCTIONS_MAX_BYTES} bytes")
        try:
            text = raw.decode()
        except UnicodeDecodeError as exc:
            raise InstructionsRefused("AGENTS.md is not UTF-8 text") from exc
        updated = datetime.fromtimestamp(info.st_mtime, UTC).isoformat()
        etag = hashlib.sha256(raw).hexdigest()
        return {"text": text, "exists": True, "updated_at": updated, "etag": etag}

    def save_instructions(self, page_id: str, text: str, base: str | None) -> dict[str, Any]:
        """Replaces AGENTS.md atomically, keeping its mode; blank text deletes it.

        base is the etag the editor loaded; a file that changed since is left alone.
        """
        if self.instructions(page_id)["etag"] != base:
            raise InstructionsChanged("AGENTS.md changed on disk")
        path = self._instructions_path(page_id)
        if not text.strip():
            path.unlink(missing_ok=True)
        else:
            mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
            atomic_private_write(path, text.encode(), mode)
        return self.instructions(page_id)

    def page(self, key: str) -> sqlite3.Row | None:
        with self._connect() as db:
            return db.execute("SELECT * FROM page WHERE id=? OR route=?", (key, key)).fetchone()

    def failing_jobs(self, page_id: str) -> int:
        with self._connect() as db:
            return db.execute(
                f"SELECT {FAILING_JOBS_SQL} FROM page p WHERE id=?", (page_id,)
            ).fetchone()[0]

    @staticmethod
    def _page_tools(db: sqlite3.Connection, page_id: str) -> list[dict[str, Any]]:
        rows = db.execute(
            """SELECT t.name, v.bundle, v.version FROM page_tool pt
            JOIN tool t ON t.id=pt.tool_id JOIN tool_version v ON v.tool_id=t.id
            AND v.version=pt.active_version
            WHERE pt.page_id=? ORDER BY t.name""",
            (page_id,),
        ).fetchall()
        return [
            {"name": row[0], **validate_bundle(json.loads(row[1])), "version": row[2]}
            for row in rows
        ]

    def _inspect_page(self, db: sqlite3.Connection, page_id: str) -> dict[str, Any]:
        page = db.execute("SELECT * FROM page WHERE id=?", (page_id,)).fetchone()
        if page is None:
            raise KeyError(page_id)
        counts = db.execute(
            "SELECT collection, COUNT(*) FROM page_record WHERE page_id=? GROUP BY collection",
            (page_id,),
        ).fetchall()
        tools = self._page_tools(db, page_id)
        active = (
            db.execute(
                "SELECT * FROM code_revision WHERE page_id=? AND version=?",
                (page_id, page["active_code_revision"]),
            ).fetchone()
            if page["active_code_revision"] is not None
            else None
        )
        revisions = db.execute(
            "SELECT version,created_at,digest,diagnostics,runtime_error FROM code_revision "
            "WHERE page_id=? ORDER BY version DESC LIMIT 100",
            (page_id,),
        ).fetchall()
        newest = self._newest_code(db, page_id)
        candidate = (
            None
            if newest is None or newest["diagnostics"] is None
            else {
                "revision": newest["version"],
                "files": _file_sizes(newest),
                "diagnostics": newest["diagnostics"][:_CANDIDATE_DIAGNOSTICS_CHARS],
            }
        )
        code = (
            None
            if active is None
            else {
                "revision": active["version"],
                "files": _file_sizes(active),
                "manifest": page_manifest(active),
                "source": active["source"],
                "dependencies": json.loads(active["dependencies"]),
                "resolved_dependencies": json.loads(active["resolved_dependencies"]),
                "lockfile": active["lockfile"],
                **json.loads(active["build_report"]),
                "bundle_size": active["artifact_size"],
                "digest": active["digest"],
                "runtime_error": active["runtime_error"],
                "revisions": [
                    {
                        "version": row[0],
                        "created_at": row[1],
                        "digest": row[2],
                        "failed": row[3] is not None and not row[3].startswith(STALE_BUILD),
                        "stale": row[3] is not None and row[3].startswith(STALE_BUILD),
                        "runtime_error": row[4],
                    }
                    for row in revisions
                ],
            }
        )
        return {
            "route": page["route"],
            "title": page["title"],
            "create_mode": bool(page["create_mode"]),
            "code": code,
            "candidate": candidate,
            "tools": [
                {
                    "name": tool["name"],
                    "version": tool["version"],
                    "operations": [tool["implementation"]["operation"]],
                    "collection": tool["implementation"]["collection"],
                }
                for tool in tools
            ],
            "collections": {collection: count for collection, count in counts},
        }

    def inspect_page(self, page_id: str, include_events: bool = False) -> dict[str, Any]:
        with self._connect() as db:
            result = self._inspect_page(db, page_id)
            rows = self.secrets.status(
                db, page_id, (result["code"] or {}).get("manifest", {}).get("secrets", [])
            )
            result["secrets"] = {
                "declared": [row["name"] for row in rows if row["declared"]],
                "granted": [row["name"] for row in rows if row["status"] == "granted"],
                "missing": [
                    row["name"] for row in rows if row["declared"] and row["status"] != "granted"
                ],
            }
            if include_events:
                result["events"] = _recent_page_events(db, page_id, 10)
            return result

    def _secret_manifest(self, db, page_id, revision=None):
        page = db.execute(
            "SELECT active_code_revision FROM page WHERE id=? AND archived_at IS NULL", (page_id,)
        ).fetchone()
        if page is None:
            raise KeyError(page_id)
        row = db.execute(
            "SELECT files FROM code_revision WHERE page_id=? AND version=?",
            (page_id, revision if revision is not None else page["active_code_revision"]),
        ).fetchone()
        return page_manifest(row) if row is not None else {}

    def page_secret_status(self, page_id):
        with self._connect() as db:
            return self.secrets.status(
                db, page_id, self._secret_manifest(db, page_id).get("secrets", [])
            )

    def change_page_secret(self, page_id, name, *, value=None, revoke=False):
        with self.transaction() as db:
            manifest = self._secret_manifest(db, page_id)
            result = self.secrets.change(
                db, page_id, manifest.get("secrets", []), name, value=value, revoke=revoke
            )
            append_page_event(
                db,
                page_id,
                None,
                kind="secret",
                state="info",
                summary="Secret revoked" if revoke else "Secret granted",
            )
            return result

    def page_secret_redactor(self, page_id, extra=()):
        with self.transaction() as db:
            return self.secrets.redactor(db, page_id, extra)

    def invocation_secrets(self, page_id, revision, export):
        with self.transaction() as db:
            manifest = self._secret_manifest(db, page_id, revision)
            declared = manifest.get("secrets", [])
            if not declared or not any(
                entry["export"] == export
                for field in ("routes", "jobs")
                for entry in manifest.get(field, [])
            ):
                return {}
            values, missing = self.secrets.snapshot(db, page_id, declared)
            # Warn once per change of the missing set, not once per call.
            summary = "Secret unavailable: " + ", ".join(missing)
            last = db.execute(
                "SELECT summary FROM page_event WHERE page_id=? AND kind='secret' "
                "ORDER BY id DESC LIMIT 1",
                (page_id,),
            ).fetchone()
            if missing and (last is None or last["summary"] != summary):
                append_page_event(
                    db, page_id, revision, kind="secret", state="error", summary=summary
                )
            return values

    def record_runner_event(
        self,
        page_id: str,
        revision: int | None,
        summary: str,
        code: str | None,
        *,
        job: bool = False,
        trace_id: str | None = None,
    ) -> bool:
        try:
            with self.transaction() as db:
                if db.execute("SELECT 1 FROM page WHERE id=?", (page_id,)).fetchone():
                    lane = "job" if job else "route"
                    if summary == "runner_started":
                        prior = db.execute(
                            "SELECT summary,trace_id FROM page_event WHERE page_id=? "
                            "AND kind='runner' AND detail LIKE ? "
                            "AND summary IN ('runner_started','runner_restarted','runner_crashed') "
                            "ORDER BY id DESC LIMIT 1",
                            (page_id, f"{lane}:%"),
                        ).fetchone()
                        if prior and prior["summary"] == "runner_crashed":
                            summary, trace_id = "runner_restarted", prior["trace_id"]
                    append_page_event(
                        db,
                        page_id,
                        revision,
                        kind="runner",
                        state="ok"
                        if summary in {"runner_started", "runner_restarted"}
                        else "error",
                        summary=summary,
                        detail=f"{lane}: {code or ''}".rstrip(),
                        trace_id=trace_id,
                    )
        except sqlite3.Error:
            return False
        return True

    def record_handler_event(self, page_id, revision, *, summary, detail, trace_id):
        """Record a failed route call. Successful calls write no row."""
        with self.transaction() as db:
            append_page_event(
                db,
                page_id,
                revision,
                kind="handler",
                state="error",
                summary=summary,
                detail=detail,
                trace_id=trace_id,
            )

    def page_event_batch(self, page_id, revision, credential_hash, after):
        """Check the active frame and read one replay window in the same snapshot."""
        with closing(self._connect()) as db:
            db.execute("BEGIN")
            page = db.execute(
                "SELECT active_code_revision FROM page WHERE id=? "
                "AND credential_hash=? AND archived_at IS NULL",
                (page_id, credential_hash),
            ).fetchone()
            if page is None:
                raise PermissionError
            if page[0] != revision:
                raise ValueError("stale revision")
            # Retention prunes oldest first, so a kept row at or before the cursor proves no gap.
            # Coalesced progress rows can vanish after the cursor without causing a reset.
            reset = (
                after is not None
                and db.execute(
                    "SELECT 1 FROM page_event WHERE page_id=? AND id<=? LIMIT 1", (page_id, after)
                ).fetchone()
                is None
            )
            events = db.execute(
                "SELECT * FROM page_event WHERE page_id=? AND id>? ORDER BY id LIMIT 16",
                (page_id, 0 if reset else after or 0),
            )
            return reset, [dict(row) for row in events]

    def page_events(self, page_id: str, revision: int | None = None) -> dict[str, Any]:
        with self._connect() as db:
            page = db.execute("SELECT route,title FROM page WHERE id=?", (page_id,)).fetchone()
            if page is None:
                raise KeyError(page_id)
            events = _recent_page_events(db, page_id, PAGE_EVENT_LIMIT)
            code = (
                db.execute(
                    "SELECT version,created_at,digest,artifact_size, "
                    "diagnostics IS NOT NULL AS failed "
                    "FROM code_revision WHERE page_id=? AND version=?",
                    (page_id, revision),
                ).fetchone()
                if revision is not None
                else None
            )
            return {**page, "events": events, "revision": dict(code) if code else None}

    def versions(self, page_id: str) -> dict[str, Any]:
        """The page's code and tool versions, newest first, for the user's history list."""
        with self._connect() as db:
            tools = db.execute(
                "SELECT t.name, v.version, v.created_at, v.version=pt.active_version, "
                "CASE WHEN EXISTS(SELECT 1 FROM audit a WHERE a.action='restore_tool' "
                "AND a.version_digest=v.digest AND a.created_at=v.created_at) "
                "THEN (SELECT MAX(o.version) FROM tool_version o WHERE o.tool_id=v.tool_id "
                "AND o.digest=v.digest AND o.version<v.version) END "
                "FROM page_tool pt JOIN tool t ON t.id=pt.tool_id "
                "JOIN tool_version v ON v.tool_id=t.id WHERE pt.page_id=? "
                "AND (v.version=pt.active_version OR v.version > "
                "(SELECT MAX(version) FROM tool_version WHERE tool_id=t.id) - 100) "
                "ORDER BY t.name, v.version DESC",
                (page_id,),
            ).fetchall()
            code = db.execute(
                "SELECT c.version,c.created_at,c.version=p.active_code_revision,c.diagnostics,"
                "CASE WHEN EXISTS(SELECT 1 FROM audit a WHERE a.action='restore_code' "
                "AND a.version_digest=c.digest AND a.created_at=c.created_at) "
                "THEN (SELECT MAX(o.version) FROM code_revision o WHERE o.page_id=c.page_id "
                "AND o.digest=c.digest AND o.version<c.version) END "
                "FROM code_revision c JOIN page p ON p.id=c.page_id WHERE c.page_id=? "
                "ORDER BY c.version DESC LIMIT 100",
                (page_id,),
            ).fetchall()
        return {
            "code": [
                {
                    "version": r[0],
                    "created_at": r[1],
                    "active": bool(r[2]),
                    "failed": r[3] is not None and not r[3].startswith(STALE_BUILD),
                    "stale": r[3] is not None and r[3].startswith(STALE_BUILD),
                    "restored_from": r[4],
                }
                for r in code
            ],
            "tools": [
                {
                    "name": r[0],
                    "version": r[1],
                    "created_at": r[2],
                    "active": bool(r[3]),
                    "restored_from": r[4],
                }
                for r in tools
            ],
        }

    def insert_record(
        self, page_id: str, collection: str, document: dict[str, Any]
    ) -> dict[str, Any]:
        record_id = str(document.get("record_id") or secrets.token_hex(12))
        stamp = now()
        with self.transaction() as db:
            if db.execute(
                "SELECT 1 FROM page_record WHERE page_id=? AND collection=? AND record_id=?",
                (page_id, collection, record_id),
            ).fetchone():
                raise RecordExists(record_id)
            db.execute(
                (
                    "INSERT INTO page_record(page_id,collection,record_id,version,revision,"
                    "document,created_at,updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?)"
                ),
                (
                    page_id,
                    collection,
                    record_id,
                    1,
                    1,
                    json.dumps(document, sort_keys=True),
                    stamp,
                    stamp,
                ),
            )
            db.execute(
                "INSERT INTO audit(page_id,action,created_at,actor,record_id) VALUES(?,?,?,?,?)",
                (page_id, "insert_record", stamp, "page", record_id),
            )
        return {**document, "record_id": record_id, "revision": 1}

    def update_record(
        self, page_id: str, collection: str, record_id: str, fields: dict[str, Any]
    ) -> dict[str, Any] | None:
        """Merge fields into one of this page's records; None when it has no such record."""
        fields = {k: v for k, v in fields.items() if k not in {"record_id", "revision"}}
        with self.transaction() as db:
            found = db.execute(
                "SELECT document, revision FROM page_record "
                "WHERE page_id=? AND collection=? AND record_id=?",
                (page_id, collection, record_id),
            ).fetchone()
            if found is None:
                return None
            document = {**json.loads(found[0]), **fields}
            stamp = now()
            db.execute(
                "UPDATE page_record SET revision=revision+1, document=?, updated_at=? "
                "WHERE page_id=? AND collection=? AND record_id=?",
                (json.dumps(document, sort_keys=True), stamp, page_id, collection, record_id),
            )
            db.execute(
                "INSERT INTO audit(page_id,action,created_at,actor,record_id) VALUES(?,?,?,?,?)",
                (page_id, "update_record", stamp, "page", record_id),
            )
        return {**document, "record_id": record_id, "revision": found[1] + 1}

    def delete_record(self, page_id: str, collection: str, record_id: str) -> bool:
        with self.transaction() as db:
            deleted = db.execute(
                "DELETE FROM page_record WHERE page_id=? AND collection=? AND record_id=?",
                (page_id, collection, record_id),
            ).rowcount
            if deleted:
                db.execute(
                    "INSERT INTO audit(page_id,action,created_at,actor,record_id) "
                    "VALUES(?,?,?,?,?)",
                    (page_id, "delete_record", now(), "page", record_id),
                )
        return bool(deleted)

    def records(
        self, page_id: str, collection: str, limit: int = 100
    ) -> tuple[list[dict[str, Any]], int]:
        with self._connect() as db:
            total = db.execute(
                "SELECT COUNT(*) FROM page_record WHERE page_id=? AND collection=?",
                (page_id, collection),
            ).fetchone()[0]
            rows = db.execute(
                "SELECT record_id, document, revision FROM page_record "
                "WHERE page_id=? AND collection=? ORDER BY created_at DESC, rowid DESC LIMIT ?",
                (page_id, collection, limit),
            ).fetchall()
        return (
            [{**json.loads(row[1]), "record_id": row[0], "revision": row[2]} for row in rows],
            total,
        )

    def matching_records(
        self,
        page_id: str,
        collection: str,
        field_filter: dict[str, Any],
        limit: int,
    ) -> tuple[list[dict[str, Any]], int]:
        field_filter = validate_record_filter(field_filter)
        predicate, parameters = _json_scalar_match(field_filter["field"], field_filter["equals"])
        with self._connect() as db:
            base = "FROM page_record WHERE page_id=? AND collection=? AND " + predicate
            query_parameters = (page_id, collection, *parameters)
            total = db.execute("SELECT COUNT(*) " + base, query_parameters).fetchone()[0]
            rows = db.execute(
                "SELECT record_id, document, revision "
                + base
                + " ORDER BY created_at DESC, record_id DESC LIMIT ?",
                (*query_parameters, limit),
            ).fetchall()
        return (
            [{**json.loads(row[1]), "record_id": row[0], "revision": row[2]} for row in rows],
            total,
        )

    def set_create_mode(self, page_id: str, enabled: bool) -> sqlite3.Row:
        with self.transaction() as db:
            db.execute(
                "UPDATE page SET create_mode=?, updated_at=? WHERE id=?",
                (int(enabled), now(), page_id),
            )
        row = self.page(page_id)
        if row is None:
            raise KeyError(page_id)
        return row

    def update_page(
        self, page_id: str, title: str | None = None, archived: bool | None = None
    ) -> sqlite3.Row:
        """Renames and archives or restores a page. Archive only hides it: nothing is deleted."""
        if archived and page_id == "home":
            raise ValueError("home cannot be archived")
        with self.transaction() as db:
            if title is not None:
                db.execute("UPDATE page SET title=? WHERE id=?", (title, page_id))
            if archived is not None:
                # archiving twice keeps the first time
                db.execute(
                    "UPDATE page SET archived_at=CASE WHEN ? THEN COALESCE(archived_at, ?) END "
                    "WHERE id=?",
                    (archived, now(), page_id),
                )
            row = db.execute("SELECT * FROM page WHERE id=?", (page_id,)).fetchone()
        if row is None:
            raise KeyError(page_id)
        return row

    def pages(
        self,
        limit: int = 200,
        before: tuple[str, str] | None = None,
        archived: bool = False,
        query: str | None = None,
    ) -> tuple[list[dict[str, Any]], tuple[str, str] | None]:
        """The live pages, or with `archived` the archived ones; `query` keeps matching titles."""
        with self._connect() as db:
            # stable order (home, then newest created): a setting toggle never moves navigation
            clauses = ["p.archived_at IS NOT NULL" if archived else "p.archived_at IS NULL"]
            parameters: list[Any] = []
            if query is not None:
                clauses.append("p.title LIKE ? ESCAPE '\\' COLLATE NOCASE")
                parameters.append(_contains(query))
            if before is not None:
                created_at, page_id = before
                clauses.append("p.id<>'home'")
                if page_id != "home":
                    clauses.append("(p.created_at < ? OR (p.created_at = ? AND p.id < ?))")
                    parameters.extend((created_at, created_at, page_id))
            where = "WHERE " + " AND ".join(clauses)
            rows = db.execute(
                "SELECT p.id,p.route,p.title,p.created_at,p.updated_at,p.create_mode,p.archived_at,"
                "creator.route AS created_by_route,COUNT(c.session_id) AS chat_count,"
                f"{FAILING_JOBS_SQL} AS failing_jobs "
                "FROM page p LEFT JOIN page creator ON creator.id=p.created_by_page_id "
                "LEFT JOIN chat c ON c.page_id=p.id "
                f"{where} GROUP BY p.id ORDER BY p.id<>'home',p.created_at DESC,p.id DESC LIMIT ?",
                (*parameters, limit + 1),
            ).fetchall()
        page_rows = rows[:limit]
        next_cursor = None
        if len(rows) > limit:
            next_cursor = (page_rows[-1]["created_at"], page_rows[-1]["id"])
        return [
            {
                "id": row["id"],
                "route": row["route"],
                "title": row["title"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
                "create_mode": bool(row["create_mode"]),
                "chat_count": row["chat_count"],
                "created_by_route": row["created_by_route"],
                "archived_at": row["archived_at"],
                "failing_jobs": row["failing_jobs"],
            }
            for row in page_rows
        ], next_cursor

    def chats(
        self,
        limit: int,
        before: tuple[str, str] | None = None,
        query: str | None = None,
        include: str | None = None,
        page: str | None = None,
        from_pane: bool = False,
        archived: bool = False,
    ) -> list[dict[str, Any]]:
        # a chat with no message sent is listed only when the caller names it (the open chat)
        clauses: list[str] = ["(c.message_sent OR c.session_id IS ?)"]
        parameters: list[Any] = [include]
        if archived:
            clauses.append("c.archived_at IS NOT NULL")
        elif not from_pane:
            # archive hides a chat from Chats and search; its pane and its open tab still read it
            clauses.append("(c.archived_at IS NULL OR c.session_id IS ?)")
            parameters.append(include)
        with self._connect() as db:
            if page is not None:
                clauses.append("c.page_id = ?")
                parameters.append(page)
            if from_pane:
                clauses.append("c.from_pane")
            if before is not None:
                updated_at, session_id = before
                clauses.append("(c.updated_at < ? OR (c.updated_at = ? AND c.session_id < ?))")
                parameters.extend((updated_at, updated_at, session_id))
            if query is not None:
                clauses.append("COALESCE(c.title, c.first_title) LIKE ? ESCAPE '\\' COLLATE NOCASE")
                parameters.append(_contains(query))
            where = f"WHERE {' AND '.join(clauses)}"
            rows = db.execute(
                "SELECT c.session_id,c.page_id,p.route AS page_route,p.title AS page_title,"
                "c.title,c.first_title,c.created_at,c.updated_at,c.last_state,c.titled_by_user,"
                "c.message_sent,c.purpose,c.from_pane,c.state_version,c.archived_at FROM chat c "
                f"JOIN page p ON p.id=c.page_id {where} "
                "ORDER BY c.updated_at DESC,c.session_id DESC LIMIT ?",
                (*parameters, limit + 1),
            ).fetchall()
        return [chat_row(row) for row in rows]

    def page_creator(self, page_id: str) -> dict[str, str] | None:
        # the page whose chat made this one; the chat itself is not recorded, so it is never guessed
        with self._connect() as db:
            row = db.execute(
                "SELECT creator.route,creator.title FROM page p "
                "JOIN page creator ON creator.id=p.created_by_page_id WHERE p.id=?",
                (page_id,),
            ).fetchone()
        return None if row is None else {"route": row["route"], "title": row["title"]}

    def unsent_chat_ids(self) -> list[str]:
        # the complement of the `chats()` rule: what the sidebar hides unless the caller names it
        with self._connect() as db:
            rows = db.execute(
                "SELECT c.session_id FROM chat c JOIN page p ON p.id=c.page_id "
                "WHERE NOT c.message_sent ORDER BY c.session_id"
            ).fetchall()
        return [row["session_id"] for row in rows]

    def approval_count(self) -> int:
        with self._connect() as db:
            return int(
                # a page build's state belongs to the web client's build owner, not to last_state
                db.execute(
                    "SELECT COUNT(*) FROM chat "
                    "WHERE last_state='approval' AND purpose<>'page_build'"
                ).fetchone()[0]
            )

    def register_chat(
        self, page_id: str, session_id: str, purpose: str = "chat", from_pane: bool = False
    ) -> dict[str, Any]:
        if purpose not in CHAT_PURPOSES:
            raise ValueError("purpose must be chat or page_build")
        if from_pane and purpose != "chat":
            raise ValueError("only a chat can come from a page's pane")
        with self.transaction() as db:
            if db.execute("SELECT 1 FROM page WHERE id=?", (page_id,)).fetchone() is None:
                raise KeyError(page_id)
            stamp = now()
            db.execute(
                "INSERT OR IGNORE INTO chat"
                "(session_id,page_id,created_at,updated_at,message_sent,purpose,from_pane) "
                "VALUES(?,?,?,?,0,?,?)",
                (session_id, page_id, stamp, stamp, purpose, from_pane),
            )
            row = db.execute(
                "SELECT page_id,purpose,from_pane FROM chat WHERE session_id=?", (session_id,)
            ).fetchone()
            if row["page_id"] != page_id:
                raise ValueError("session belongs to another page")
            if row["purpose"] != purpose:
                raise ValueError("session already registered with a different purpose")
            if bool(row["from_pane"]) != from_pane:
                raise ValueError("session already registered from a different place")
        return self.chat(session_id)

    def ensure_hosted_chat(self, session_id: str) -> None:
        with self.transaction() as db:
            stamp = now()
            db.execute(
                "INSERT OR IGNORE INTO chat"
                "(session_id,page_id,title,created_at,updated_at,last_state,message_sent) "
                "VALUES(?,'home','Hosted agent',?,?,'idle',1)",
                (session_id, stamp, stamp),
            )
            row = db.execute(
                "SELECT page_id,purpose,from_pane FROM chat WHERE session_id=?", (session_id,)
            ).fetchone()
            if (row["page_id"], row["purpose"], row["from_pane"]) != ("home", "chat", 0):
                raise ValueError("hosted session already registered as a different chat")

    def chat(self, session_id: str) -> dict[str, Any]:
        with self._connect() as db:
            row = db.execute(
                "SELECT session_id,page_id,title,first_title,created_at,updated_at,last_state,"
                "titled_by_user,message_sent,purpose,from_pane,state_version,archived_at "
                "FROM chat WHERE session_id=?",
                (session_id,),
            ).fetchone()
        if row is None:
            raise KeyError(session_id)
        return chat_row(row)

    def chat_session_ids(self) -> list[str]:
        """Every chat's zeta session id, oldest first (the old-chat migration's candidates)."""
        with self._connect() as db:
            rows = db.execute("SELECT session_id FROM chat ORDER BY created_at").fetchall()
        return [row["session_id"] for row in rows]

    def update_chat(
        self,
        session_id: str,
        changes: dict[str, Any],
        expected: tuple[str | None, int] | None = None,
    ) -> dict[str, Any]:
        """Writes `changes`. `expected` (last_state, state_version) makes it a compare-and-set:
        a tab that does not hold the chat corrects a stale state only if the holder wrote
        no state since it read the row (ChatChanged otherwise). `message` (a user send)
        moves the chat to the top of the list and restores an archived chat. `archived` archives
        or restores; it never moves the chat, so a restored chat is back at its old place."""
        # a title-only write is an automatic name; it never replaces a title the user chose
        changes = dict(changes)
        sent = "first_message" in changes
        first_title = changes.pop("first_message", None)
        message = changes.pop("message", False)
        archived = changes.pop("archived", None)
        keep_user_title = "title" in changes and "titled_by_user" not in changes
        assignments = [
            "title=CASE WHEN titled_by_user THEN title ELSE ? END"
            if key == "title" and keep_user_title
            else f"{key}=?"
            for key in changes
        ]
        # updated_at is the last user message time, so the list order and time follow user sends
        # only: states (a stop, a re-park, an agent turn), renames, approvals and a first_message
        # without `message` (the history repair on open, an old message) never move a chat
        assignments.append(f"updated_at=CASE WHEN {int(message)} THEN ? ELSE updated_at END")
        if "last_state" in changes:
            # the compare-and-set key: it only grows, so a state seen before can never match again
            assignments.append("state_version=state_version+1")
        if sent:
            # the first send marks the chat sent and keeps the first title; repeats change nothing
            assignments.append("message_sent=1,first_title=COALESCE(first_title,?)")
        elif changes.get("last_state") in ("running", "approval", "failed"):
            # a turn ran, so the chat was sent even when the client never recorded its first message
            assignments.append("message_sent=1")
        if message:
            # a send from a tab opened before the archive: the chat is in use again, so it is back
            archived = False
        if archived is not None:
            assignments.append("archived_at=CASE WHEN ? THEN COALESCE(archived_at, ?) END")
        with self.transaction() as db:
            updated = db.execute(
                f"UPDATE chat SET {','.join(assignments)} WHERE session_id=?"
                + (" AND last_state IS ? AND state_version=?" if expected else ""),
                (
                    *changes.values(),
                    now(),
                    *([first_title] if sent else []),
                    *([archived, now()] if archived is not None else []),
                    session_id,
                    *(expected or ()),
                ),
            ).rowcount
            if not updated:
                found = db.execute("SELECT 1 FROM chat WHERE session_id=?", (session_id,))
                if expected and found.fetchone():
                    raise ChatChanged(session_id)
                raise KeyError(session_id)
            if sent:
                # older code reads only `title`, so an unnamed chat also takes the first title there
                db.execute(
                    "UPDATE chat SET title=first_title "
                    "WHERE session_id=? AND title IS NULL AND NOT titled_by_user",
                    (session_id,),
                )
        return self.chat(session_id)

    def save_session(
        self, page_id: str, expected: str | None, session_id: str
    ) -> tuple[bool, str | None]:
        with self.transaction() as db:
            stamp = now()
            updated = db.execute(
                "UPDATE page SET zeta_session_id=?,updated_at=? WHERE id=? AND zeta_session_id IS ?",  # noqa: E501
                (session_id, stamp, page_id, expected),
            ).rowcount
            row = db.execute("SELECT zeta_session_id FROM page WHERE id=?", (page_id,)).fetchone()
            if row is None:
                raise KeyError(page_id)
            if updated:
                owner = db.execute(
                    "SELECT page_id FROM chat WHERE session_id=?", (session_id,)
                ).fetchone()
                if owner is not None and owner["page_id"] != page_id:
                    raise ValueError("session belongs to another page")
                db.execute(
                    "INSERT INTO chat(session_id,page_id,created_at,updated_at,message_sent) "
                    "VALUES(?,?,?,?,0) ON CONFLICT(session_id) DO NOTHING",
                    (session_id, page_id, stamp, stamp),
                )
            return updated == 1, row[0]

    def create_page(
        self,
        route: str,
        title: str,
        package: Any = None,
        principal_id: str = "home",
        tools: Any = None,
    ) -> tuple[sqlite3.Row, str, bool, str | None]:
        package = package or {"source": _MINIMAL_PAGE_SOURCE, "dependencies": {}}
        bundles = [] if tools is None else tools
        validate_schema(
            {"route": route, "title": title, "package": package, "tools": bundles},
            CREATE_PAGE_SCHEMA,
        )
        bundles = [
            validate_bundle(bundle, f"/tools/{index}", reject_conflicting_output=True)
            for index, bundle in enumerate(bundles)
        ]
        with self._connect() as db:
            principal = db.execute(
                "SELECT create_mode FROM page WHERE id=?", (principal_id,)
            ).fetchone()
            if principal is None or not principal[0]:
                raise PermissionError("forbidden: create mode is off")
            existing = db.execute("SELECT * FROM page WHERE route=?", (route,)).fetchone()
            if existing is not None:
                active = db.execute(
                    "SELECT source,dependencies,digest FROM code_revision WHERE page_id=? AND version=?",  # noqa: E501
                    (existing["id"], existing["active_code_revision"]),
                ).fetchone()
                existing_tools = db.execute(
                    "SELECT v.bundle FROM page_tool pt JOIN tool t ON t.id=pt.tool_id "
                    "JOIN tool_version v ON v.tool_id=t.id AND v.version=pt.active_version "
                    "WHERE pt.page_id=? ORDER BY t.name",
                    (existing["id"],),
                ).fetchall()
                requested_tools = [
                    canonical_bundle(bundle)
                    for bundle in sorted(bundles, key=lambda item: item["name"])
                ]
                if (
                    existing["title"] == title
                    and active is not None
                    and active["source"] == package["source"]
                    and json.loads(active["dependencies"])
                    == effective_dependencies(package["dependencies"])
                    and [row[0] for row in existing_tools] == requested_tools
                ):
                    return existing, active["digest"], True, _missing_update_note(bundles)
                raise ValidationError("/route", "unused route or equivalent request", "conflict")
        page_id = secrets.token_hex(12)
        try:
            built = build_page(self.root, page_id, package["source"], package["dependencies"])
        except PageBuildError as exc:
            raise ValidationError(
                "/package/source", "a valid build", exc.code, exc.diagnostics
            ) from exc
        stamp = now()
        token = secrets.token_urlsafe(32)
        created_paths: set[Path] = set()
        try:
            workspace = self.root / "pages" / page_id / "workspace"
            workspace.mkdir(mode=0o700, parents=True)
            workspace.chmod(0o700)
            created_paths.add(workspace.parent)
            credential = self.root / "credentials" / page_id
            created_paths.add(credential)
            atomic_private_write(credential, token.encode())
            with self.transaction() as db:
                principal = db.execute(
                    "SELECT create_mode FROM page WHERE id=?", (principal_id,)
                ).fetchone()
                if principal is None or not principal[0]:
                    raise PermissionError("forbidden: create mode is off")
                if db.execute("SELECT 1 FROM page WHERE route=?", (route,)).fetchone():
                    raise _RouteTaken
                # bundle files are shared by digest and never removed on failure: once the lock
                # is released, another committed call may own the same file
                for bundle in bundles:
                    path = self.root / "bundles" / f"{bundle_digest(bundle)}.json"
                    atomic_private_write(path, (canonical_bundle(bundle) + "\n").encode())
                hook = getattr(self, "before_create_commit", None)
                if hook is not None:
                    hook()
                db.execute(
                    "INSERT INTO page(id,route,title,active_code_revision,created_at,updated_at,credential_hash,created_by_page_id) "  # noqa: E501
                    "VALUES(?,?,?,?,?,?,?,?)",
                    (
                        page_id,
                        route,
                        title,
                        1,
                        stamp,
                        stamp,
                        hashlib.sha256(token.encode()).hexdigest(),
                        principal_id,
                    ),
                )
                db.execute(
                    "INSERT INTO code_revision(page_id,version,source,dependencies,resolved_dependencies,lockfile,build_report,digest,artifact_size,diagnostics,runtime_error,created_at) "  # noqa: E501
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        page_id,
                        1,
                        package["source"],
                        json.dumps(built["dependencies"], sort_keys=True),
                        json.dumps(built["resolved_dependencies"], sort_keys=True),
                        built["lockfile"],
                        _build_report(built),
                        built["digest"],
                        built["size"],
                        None,
                        None,
                        stamp,
                    ),
                )
                append_page_event(
                    db,
                    page_id,
                    1,
                    kind="build",
                    state="ok",
                    summary="Build succeeded",
                    detail=f"Bundle size: {built['size']:,} bytes.",
                )
                db.execute(
                    "INSERT INTO audit(page_id,action,version_digest,created_at) VALUES(?,?,?,?)",
                    (page_id, "create_page", built["digest"], stamp),
                )
                for bundle in bundles:
                    tool_id = secrets.token_hex(12)
                    digest = bundle_digest(bundle)
                    db.execute(
                        "INSERT INTO tool VALUES(?,?,?,?)",
                        (tool_id, page_id, bundle["name"], stamp),
                    )
                    db.execute(
                        "INSERT INTO tool_version VALUES(?,?,?,?,?)",
                        (tool_id, 1, digest, canonical_bundle(bundle), stamp),
                    )
                    db.execute(
                        "INSERT INTO page_tool VALUES(?,?,?,?)", (page_id, tool_id, 1, stamp)
                    )
                    db.execute(
                        "INSERT INTO audit(page_id,action,version_digest,created_at) VALUES(?,?,?,?)",  # noqa: E501
                        (page_id, "create_tool", digest, stamp),
                    )
        except _RouteTaken:
            self._cleanup_create_paths(created_paths)
            # another call took the route while this one built: answer as that page now decides
            return self.create_page(route, title, package, principal_id, tools)
        except (ValidationError, PermissionError):
            self._cleanup_create_paths(created_paths)
            raise
        except Exception as exc:
            self._cleanup_create_paths(created_paths)
            raise ValidationError("", "atomic page creation", "create_failed") from exc
        except BaseException:
            self._cleanup_create_paths(created_paths)
            raise
        row = self.page(page_id)
        assert row is not None
        return row, built["digest"], False, _missing_update_note(bundles)

    @staticmethod
    def _cleanup_create_paths(paths: set[Path]) -> None:
        for path in sorted(paths, key=lambda item: len(item.parts), reverse=True):
            if path.is_dir():
                shutil.rmtree(path, ignore_errors=True)
            else:
                path.unlink(missing_ok=True)

    def create_tool(
        self, page_id: str, bundle: Any, validation_prefix: str = "", target: str | None = None
    ) -> tuple[dict[str, Any], str, str | None]:
        """Add a tool version to target (route or id; default page_id) as principal page_id.

        target must be page_id itself or a page page_id created (created_by_page_id).
        """
        bundle = validate_bundle(bundle, validation_prefix, reject_conflicting_output=True)
        encoded = canonical_bundle(bundle)
        digest = bundle_digest(bundle)
        stamp = now()
        try:
            with self.transaction() as db:
                principal = db.execute(
                    "SELECT create_mode FROM page WHERE id=?", (page_id,)
                ).fetchone()
                if principal is None or not principal[0]:
                    raise PermissionError("forbidden: create mode is off")
                if target is not None:
                    owner = db.execute(
                        "SELECT id FROM page WHERE (id=? OR route=?) "
                        "AND (id=? OR created_by_page_id=?)",
                        (target, target, page_id, page_id),
                    ).fetchone()
                    if owner is None:
                        raise ValidationError(
                            "/page",
                            "this page or a page created from this page",
                            "forbidden",
                            "You can add tools only to this page or to a page created from "
                            "this page. To change another page, open that page's chat.",
                        )
                    page_id = owner[0]
                tool = db.execute(
                    "SELECT id FROM tool WHERE owner_page_id=? AND name=?",
                    (page_id, bundle["name"]),
                ).fetchone()
                if tool is None:
                    tool_id = secrets.token_hex(12)
                    version = 1
                    db.execute(
                        "INSERT INTO tool VALUES(?,?,?,?)",
                        (tool_id, page_id, bundle["name"], stamp),
                    )
                else:
                    tool_id = tool[0]
                    version = db.execute(
                        "SELECT COALESCE(MAX(version), 0) + 1 FROM tool_version WHERE tool_id=?",
                        (tool_id,),
                    ).fetchone()[0]
                atomic_private_write(
                    self.root / "bundles" / f"{digest}.json", (encoded + "\n").encode()
                )
                db.execute(
                    "INSERT INTO tool_version VALUES(?,?,?,?,?)",
                    (tool_id, version, digest, encoded, stamp),
                )
                db.execute(
                    "INSERT INTO page_tool VALUES(?,?,?,?) ON CONFLICT(page_id,tool_id) "
                    "DO UPDATE SET active_version=excluded.active_version, "
                    "assigned_at=excluded.assigned_at",
                    (page_id, tool_id, version, stamp),
                )
                db.execute(
                    "INSERT INTO audit(page_id,action,version_digest,created_at) VALUES(?,?,?,?)",
                    (page_id, "create_tool", digest, stamp),
                )
                note = _missing_update_note(self._page_tools(db, page_id))
            created = {"tool_id": tool_id, "name": bundle["name"], "version": version}
            if target is not None:
                created["page_id"] = page_id
            return created, digest, note
        except Exception:
            raise

    def page_tools(self, page_id: str) -> list[dict[str, Any]]:
        with self._connect() as db:
            return self._page_tools(db, page_id)

    def rollback_tool(
        self, page_id: str, name: str, version: Any, expected_version: Any
    ) -> dict[str, Any]:
        """Append a copy of an earlier tool version and make it active, if the active one
        is still expected_version; the replaced version stays listed, so a restore can be undone."""
        validate_schema(
            {"version": version, "expected_version": expected_version}, _RESTORE_ARGS_SCHEMA
        )
        with self.transaction() as db:
            page = db.execute("SELECT create_mode FROM page WHERE id=?", (page_id,)).fetchone()
            if page is None or not page[0]:
                raise PermissionError("forbidden: create mode is off")
            row = db.execute(
                """SELECT pt.tool_id, pt.active_version, v.digest, v.bundle,
                (SELECT MAX(version) FROM tool_version WHERE tool_id=pt.tool_id)
                FROM page_tool pt
                JOIN tool t ON t.id=pt.tool_id
                JOIN tool_version v ON v.tool_id=pt.tool_id AND v.version=?
                WHERE pt.page_id=? AND t.name=?""",
                (version, page_id, name),
            ).fetchone()
            if row is None:
                raise ValidationError(
                    "/version",
                    "an existing version of a tool on this page",
                    "not_found",
                    "Call inspect_page and pick a tool name and an earlier version.",
                )
            if row["active_version"] != expected_version:
                raise ValidationError(
                    "/expected_version",
                    "current active tool version",
                    "conflict",
                    "Call inspect_page, set expected_version to the tool's version, and retry.",
                )
            restored = row[4] + 1
            stamp = now()
            db.execute(
                "INSERT INTO tool_version VALUES(?,?,?,?,?)",
                (row["tool_id"], restored, row["digest"], row["bundle"], stamp),
            )
            db.execute(
                "UPDATE page_tool SET active_version=?,assigned_at=? WHERE page_id=? AND tool_id=?",
                (restored, stamp, page_id, row["tool_id"]),
            )
            db.execute(
                "INSERT INTO audit(page_id,action,version_digest,created_at) VALUES(?,?,?,?)",
                (page_id, "restore_tool", row["digest"], stamp),
            )
        return {"name": name, "version": restored, "restored_from": version}

    def write_page(
        self,
        page_id: str,
        source: str = "",
        dependencies: dict[str, str] | None = None,
        expected_revision: int | None = None,
        files: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        trace = secrets.token_hex(16)
        if files is not None:
            manifest, files, dependencies = validate_files(files)
            source = files[manifest["client"]]
        if dependencies is None:
            dependencies = {}
        if self.page(page_id) is None:
            raise ValidationError("/page", "an existing page", "not_found")
        with self._connect() as db:
            # active first: a write committing between the reads then fails as a conflict
            current = db.execute(
                "SELECT COALESCE(active_code_revision, 0) FROM page WHERE id=?", (page_id,)
            ).fetchone()[0]
            newest = self._newest_code(db, page_id)
        newest = newest["version"] if newest else 0
        # the newest code, failed builds included, is what the tools show; every write moves it,
        # so a write against it cannot silently replace another chat's write.
        if expected_revision is not None and expected_revision != newest:
            raise ValidationError(
                "/expected_revision",
                "the newest code revision",
                "conflict",
                f"expected_revision {expected_revision} is not the newest code revision "
                f"{newest}; read the page again and redo the change.",
                {"revision": newest},
            )
        migrations = self._migrations(files)
        stamp = now()
        error_code = "compile_error"
        try:
            kwargs = {"files": files} if files is not None else {}
            result = build_page(self.root, page_id, source, dependencies, **kwargs)
            diagnostics = None
            digest = result["digest"]
            size = result["size"]
            if migrations:
                self.data.test_migrations(page_id, migrations)
        except PageDataError as exc:
            diagnostics = self._migration_error(exc)
            error_code = exc.code
            digest = size = None
        except PageBuildError as exc:
            result = {
                "dependencies": dependencies,
                "resolved_dependencies": {},
                "lockfile": "",
            }
            diagnostics = exc.diagnostics
            error_code = exc.code
            digest = None
            size = None
        gate = _activation(self.activation, page_id) if diagnostics is None else nullcontext()
        with gate:
            with self.transaction() as db:
                active = db.execute(
                    "SELECT COALESCE(active_code_revision, 0) FROM page WHERE id=?", (page_id,)
                ).fetchone()[0]
                stale = active != current
                if stale:
                    diagnostics = f"{STALE_BUILD} {current}, but revision {active} is now active"
                    error_code = "conflict"
                    digest = None
                    size = None
                version = db.execute(
                    "SELECT COALESCE(MAX(version), 0) + 1 FROM code_revision WHERE page_id=?",
                    (page_id,),
                ).fetchone()[0]
                db.execute(
                    (
                        "INSERT INTO code_revision(page_id,version,source,dependencies,"
                        "resolved_dependencies,lockfile,build_report,digest,artifact_size,"
                        "diagnostics,runtime_error,created_at,files,server_digest) "
                        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
                    ),
                    (
                        page_id,
                        version,
                        source,
                        json.dumps(result.get("dependencies", dependencies), sort_keys=True),
                        json.dumps(result.get("resolved_dependencies", {}), sort_keys=True),
                        result.get("lockfile", ""),
                        _build_report(result),
                        digest,
                        size,
                        diagnostics,
                        None,
                        stamp,
                        json.dumps(files, sort_keys=True) if files is not None else None,
                        result.get("server_digest") if diagnostics is None else None,
                    ),
                )
                append_page_event(
                    db,
                    page_id,
                    version,
                    kind="build",
                    state="ok" if diagnostics is None else "error",
                    summary="Build succeeded"
                    if diagnostics is None
                    else f"Build failed ({error_code})",
                    trace_id=trace,
                    detail=f"Bundle size: {size:,} bytes." if diagnostics is None else diagnostics,
                )
                if diagnostics is None and not migrations:
                    self._promote(db, page_id, active or None, version)
                db.execute(
                    "INSERT INTO audit(page_id,action,version_digest,created_at,actor) "
                    "VALUES(?,?,?,?,?)",
                    (page_id, "write_page", digest, stamp, "page"),
                )
            if diagnostics is None and migrations:
                self._activate_migrations(page_id, active or None, version, migrations, trace)
        if diagnostics:
            raise ValidationError(
                "/source",
                "a current valid build",
                error_code,
                diagnostics,
                {"revision": version, "trace_id": trace},
            )
        return {
            "page_id": page_id,
            "revision": version,
            "digest": digest,
            "size": size,
            "dependencies": result["dependencies"],
            "resolved_dependencies": result["resolved_dependencies"],
            "lockfile": result["lockfile"],
        }

    @staticmethod
    def _newest_code(db: sqlite3.Connection, page_id: str) -> sqlite3.Row | None:
        """The newest code a page's chat works on: a failed build too, so it can be fixed; a
        skipped stale build is not, because another write replaced it."""
        return db.execute(
            "SELECT * FROM code_revision WHERE page_id=? AND "
            "(diagnostics IS NULL OR diagnostics NOT LIKE ?) ORDER BY version DESC LIMIT 1",
            (page_id, STALE_BUILD + "%"),
        ).fetchone()

    def read_page_file(
        self, page_id: str, path: str, offset: int = 0, limit: int = 500
    ) -> dict[str, Any]:
        with self._connect() as db:
            row = self._newest_code(db, page_id)
        if row is None:
            raise ValidationError("/path", "a page with code", "not_found", _NO_CODE_HINT)
        # shortcut: chunks count lines, so one huge line is returned whole; count bytes if needed
        files = _page_files(row)
        if path not in files:
            raise ValidationError("/path", "a listed package file", "not_found")
        lines = files[path].splitlines(keepends=True)
        end = min(offset + limit, len(lines))
        return {
            "path": path,
            "revision": row["version"],
            "failed": row["diagnostics"] is not None,
            "content": "".join(lines[offset:end]),
            "offset": offset,
            "total_lines": len(lines),
            "next_offset": end if end < len(lines) else None,
        }

    def edit_page(
        self, page_id: str, path: str, edits: list[dict[str, str]], expected_revision: int
    ) -> dict[str, Any]:
        """Replace each old_string exactly once in one page file, then build it like write_page;
        nothing is written unless every edit matches."""
        with self._connect() as db:
            row = self._newest_code(db, page_id)
        if row is None:
            raise ValidationError("/path", "a page with code", "not_found", _NO_CODE_HINT)
        if row["version"] != expected_revision:
            raise ValidationError(
                "/expected_revision",
                "the revision read_page_file returned",
                "conflict",
                "the page changed; read the file again and redo the edit.",
                {"revision": row["version"]},
            )
        files = _page_files(row)
        if path not in files:
            raise ValidationError("/path", "a listed package file", "not_found")
        text = files[path]
        for index, edit in enumerate(edits):
            count = text.count(edit["old_string"])
            if count != 1:
                raise ValidationError(
                    f"/edits/{index}/old_string",
                    "text that occurs exactly once in the file",
                    "edit_error",
                    f"found {count} matches; nothing was changed. "
                    + (
                        "read the file and copy the text exactly."
                        if count == 0
                        else "include more surrounding text so it matches once."
                    ),
                )
            text = text.replace(edit["old_string"], edit["new_string"], 1)
        files[path] = text
        if row["files"] is not None:
            return self.write_page(page_id, expected_revision=row["version"], files=files)
        try:
            package = json.loads(files["package.json"])
            dependencies = package["dependencies"]
            validate_schema(dependencies, PAGE_PACKAGE_SCHEMA["properties"]["dependencies"])
        except (ValueError, KeyError, TypeError) as exc:
            raise ValidationError(
                "/edits", "package.json with a dependencies map of strings", "edit_error"
            ) from exc
        return self.write_page(page_id, files["src/Page.tsx"], dependencies, row["version"])

    def restore_code(self, page_id: str, version: Any, expected_version: Any) -> dict[str, Any]:
        """Append a copy of an old code revision; history is never rewritten."""
        validate_schema(
            {"version": version, "expected_version": expected_version}, _RESTORE_ARGS_SCHEMA
        )
        with _activation(self.activation, page_id):
            with self.transaction() as db:
                page = db.execute(
                    "SELECT id,create_mode,active_code_revision FROM page WHERE id=?", (page_id,)
                ).fetchone()
                if page is None or not edits_own_page(page):
                    raise PermissionError("forbidden: create mode is off")
                if page["active_code_revision"] != expected_version:
                    raise ValidationError("/expected_version", "current code revision", "conflict")
                source = db.execute(
                    "SELECT * FROM code_revision WHERE page_id=? AND version=?", (page_id, version)
                ).fetchone()
                if source is None or source["digest"] is None or source["diagnostics"] is not None:
                    raise ValidationError("/version", "a successful code revision", "not_found")
                migrations = self._migrations(_page_files(source)) if source["files"] else {}
                new_version = db.execute(
                    "SELECT COALESCE(MAX(version),0)+1 FROM code_revision WHERE page_id=?",
                    (page_id,),
                ).fetchone()[0]
                stamp = now()
                db.execute(
                    "INSERT INTO code_revision(page_id,version,source,dependencies,resolved_dependencies,lockfile,build_report,digest,artifact_size,diagnostics,runtime_error,created_at,files,server_digest) "  # noqa: E501
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        page_id,
                        new_version,
                        source["source"],
                        source["dependencies"],
                        source["resolved_dependencies"],
                        source["lockfile"],
                        source["build_report"],
                        source["digest"],
                        source["artifact_size"],
                        None,
                        None,
                        stamp,
                        source["files"],
                        source["server_digest"],
                    ),
                )
                if not migrations:
                    self._promote(db, page_id, expected_version, new_version)
                db.execute(
                    "INSERT INTO audit(page_id,action,version_digest,created_at,actor) VALUES(?,?,?,?,?)",  # noqa: E501
                    (page_id, "restore_code", source["digest"], stamp, "page"),
                )
                append_page_event(
                    db,
                    page_id,
                    new_version,
                    kind="restore",
                    state="ok",
                    summary=f"Restored revision {version} as revision {new_version}",
                )
            if migrations:
                # A successful historical revision never reapplies or reverses a migration.
                self._activate_migrations(
                    page_id, expected_version, new_version, migrations, secrets.token_hex(16)
                )
        return {"revision": new_version, "restored_from": version, "digest": source["digest"]}

    def page_code(self, page_id: str, *, revision: int | None = None) -> dict[str, Any] | None:
        with self._connect() as db:
            code = db.execute(
                "SELECT * FROM code_revision WHERE page_id=? AND version=COALESCE(?, "
                "(SELECT active_code_revision FROM page WHERE id=?))",
                (page_id, revision, page_id),
            ).fetchone()
        return dict(code) if code else None

    def rebuild_artifact(self, page_id: str) -> None:
        """Rebuild the active revision's missing bundle from its saved source and lockfile."""
        code = self.page_code(page_id)
        if code is None or (self.root / "bundles" / f"{code['digest']}.js").is_file():
            return
        # a frame GET must not hold a worker thread on a running or recently failed rebuild
        failed = (page_id, code["digest"])
        failed_at = self._failed_rebuilds.get(failed)
        if failed_at is not None and time.monotonic() - failed_at < REBUILD_RETRY_SECONDS:
            raise PageBuildError("the last rebuild of this revision failed; try again later")
        try:
            built = build_page(
                self.root,
                page_id,
                code["source"],
                json.loads(code["dependencies"]),
                code["lockfile"] or None,
                wait=False,
                **({"files": _page_files(code)} if code["files"] is not None else {}),
            )
            if (
                built["digest"] != code["digest"]
                or built.get("server_digest") != code["server_digest"]
            ):
                raise PageBuildError("the rebuilt artifact differs from the saved revision")
        except PageBuildError as exc:
            self._failed_rebuilds[failed] = time.monotonic()
            with self.transaction() as db:
                append_page_event(
                    db,
                    page_id,
                    code["version"],
                    kind="build",
                    state="error",
                    summary="Missing bundle could not be rebuilt",
                    detail=exc.diagnostics,
                )
            raise
        with self.transaction() as db:
            append_page_event(
                db,
                page_id,
                code["version"],
                kind="build",
                state="ok",
                summary="Missing bundle rebuilt",
                detail=f"Bundle size: {built['size']:,} bytes.",
            )

    def set_runtime_error(
        self,
        page_id: str,
        revision: int,
        error: str,
        line: int | None = None,
        column: int | None = None,
    ) -> str:
        # Keep the first error: it is the cause, and an error loop writes nothing more.
        with self.transaction() as db:
            error = self.secrets.redactor(db, page_id).redact(error)
            # SQLite cannot store lone surrogates from a browser error report.
            error = error.encode("utf-8", "ignore").decode()
            detail = f"Bundle line {line}, column {column}\n{error}" if line and column else error
            error = error[:PAGE_EVENT_DETAIL_CHARS]
            changed = db.execute(
                "UPDATE code_revision SET runtime_error=? "
                "WHERE page_id=? AND version=? AND runtime_error IS NULL",
                (error, page_id, revision),
            ).rowcount
            if changed:
                append_page_event(
                    db,
                    page_id,
                    revision,
                    kind="runtime",
                    state="error",
                    summary="Frame error",
                    detail=detail,
                )
            return error

    def tool_bundle(self, page_id: str, name: str) -> dict[str, Any] | None:
        with self._connect() as db:
            row = db.execute(
                """SELECT v.bundle FROM page_tool pt JOIN tool t ON t.id=pt.tool_id
                JOIN tool_version v ON v.tool_id=t.id AND v.version=pt.active_version
                WHERE pt.page_id=? AND t.name=?""",
                (page_id, name),
            ).fetchone()
        return validate_bundle(json.loads(row[0])) if row else None
