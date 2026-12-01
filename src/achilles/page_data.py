"""Host-owned SQLite for page code. The caller supplies an authenticated page identity."""

import hashlib
import json
import math
import os
import re
import sqlite3 as sql
import stat
import tempfile
import time
from contextlib import closing, contextmanager
from pathlib import Path

MIGRATION_PATH = r"migrations/[0-9]{4}_[A-Za-z0-9_-]+\.sql"
_LEDGER = "_achilles_migrations"
_SQL_LIMIT = 64 * 1024
_VALUE_LIMIT = 256 * 1024
_RESULT_LIMIT = 512 * 1024
_ROW_LIMIT = 1000
_STATEMENT_LIMIT = 32
_PRAGMAS = {"table_info", "table_xinfo", "index_list", "index_info", "foreign_key_list"}
_FUNCTIONS = set(
    """
abs avg changes char coalesce concat concat_ws count date datetime format glob group_concat
hex ifnull iif instr json json_array json_array_length json_error_position json_extract
json_group_array json_group_object json_insert json_object json_patch json_quote json_remove
json_replace json_set json_type json_valid julianday last_insert_rowid length like likelihood
likely lower ltrim max min nullif octet_length printf quote random randomblob replace round
row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value
rtrim sign strftime substr substring sum time timediff total trim typeof unhex unicode unixepoch
unlikely upper zeroblob -> ->>
""".split()
)
_DML = {sql.SQLITE_INSERT, sql.SQLITE_UPDATE, sql.SQLITE_DELETE}
_DDL = {
    sql.SQLITE_CREATE_INDEX,
    sql.SQLITE_CREATE_TABLE,
    sql.SQLITE_CREATE_TRIGGER,
    sql.SQLITE_CREATE_VIEW,
    sql.SQLITE_DROP_INDEX,
    sql.SQLITE_DROP_TABLE,
    sql.SQLITE_DROP_TRIGGER,
    sql.SQLITE_DROP_VIEW,
    sql.SQLITE_ALTER_TABLE,
    sql.SQLITE_REINDEX,  # SQLite sends it while CREATE INDEX builds the index
}
_EMPTY = re.compile(r"(?:\s|;|--[^\n]*(?:\n|$)|/\*.*?\*/)*\Z", re.DOTALL)


class PageDataError(Exception):
    def __init__(self, code, statement_index=None, migration=None):
        super().__init__(code)
        self.code = code
        self.statement_index = statement_index
        self.migration = migration

    def response(self):
        return {
            "error": self.code,
            **(
                {"statement_index": self.statement_index}
                if self.statement_index is not None
                else {}
            ),
        }


def _authorizer(mode):
    def authorize(action, first, second, database, _source):
        a, b = (first or "").lower(), (second or "").lower()
        if _LEDGER in (a, b) or database not in (None, "main"):
            return sql.SQLITE_DENY
        if action in (sql.SQLITE_SELECT, sql.SQLITE_RECURSIVE):
            return sql.SQLITE_OK
        if action == sql.SQLITE_READ and not a.startswith("pragma_"):
            return sql.SQLITE_OK
        if action == sql.SQLITE_FUNCTION and (
            b in _FUNCTIONS
            or mode == "migration"
            and b.startswith(("sqlite_rename_", "sqlite_drop_"))
        ):
            return sql.SQLITE_OK
        if action == sql.SQLITE_PRAGMA and a in _PRAGMAS and b:
            return sql.SQLITE_OK
        if action in _DML and mode != "read" and not a.startswith("pragma_"):
            # SQLite itself protects sqlite_master (writable_schema is never allowed).
            if (
                not a.startswith("sqlite_")
                or mode == "migration"
                and a in ("sqlite_master", "sqlite_schema", "sqlite_sequence")
            ):
                return sql.SQLITE_OK
        if mode == "migration" and action in _DDL:
            return sql.SQLITE_OK
        return sql.SQLITE_DENY

    return authorize


def _sqlite_error(exc, index=None):
    code = getattr(exc, "sqlite_errorcode", 0) & 0xFF
    if (
        code == sql.SQLITE_AUTH
        or str(exc).startswith(
            (
                "not authorized",
                "cannot VACUUM from within a transaction",
            )
        )
        or (str(exc).startswith("table sqlite_") and str(exc).endswith(" may not be modified"))
    ):
        name = "sql_denied"
    elif code == sql.SQLITE_INTERRUPT:
        name = "sql_timeout"
    elif code in (sql.SQLITE_LOCKED, sql.SQLITE_BUSY):
        name = "sql_busy"
    elif code == sql.SQLITE_CONSTRAINT:
        name = "sql_constraint"
    elif code in (sql.SQLITE_TOOBIG, sql.SQLITE_FULL):
        name = "sql_limit"
    else:
        name = "sql_invalid"
    return PageDataError(name, index)


@contextmanager
def _connect(path, *, read_only=False):
    target = path.as_uri() + "?mode=ro" if read_only else path
    try:
        with closing(sql.connect(target, uri=read_only, isolation_level=None, timeout=5)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=FILE")
            if not read_only:
                db.execute("PRAGMA synchronous=FULL")
                db.execute("PRAGMA max_page_count=16384")
            if hasattr(db, "setconfig"):
                db.setconfig(sql.SQLITE_DBCONFIG_DEFENSIVE, True)
            for category, limit in (
                (sql.SQLITE_LIMIT_LENGTH, _VALUE_LIMIT),
                (sql.SQLITE_LIMIT_SQL_LENGTH, _SQL_LIMIT),
                (sql.SQLITE_LIMIT_COLUMN, 64),
                (sql.SQLITE_LIMIT_EXPR_DEPTH, 50),
                (sql.SQLITE_LIMIT_COMPOUND_SELECT, 16),
                (sql.SQLITE_LIMIT_ATTACHED, 0),
                (sql.SQLITE_LIMIT_VARIABLE_NUMBER, 128),
                (sql.SQLITE_LIMIT_VDBE_OP, 100_000),
            ):
                db.setlimit(category, limit)
            yield db
    except sql.Error as exc:
        raise _sqlite_error(exc) from None
    except (OSError, MemoryError):
        raise PageDataError("sql_limit_or_unavailable") from None


def _check_statement(item, index):
    if not isinstance(item, dict) or set(item) - {"sql", "parameters"}:
        raise PageDataError("sql_invalid", index)
    text, params = item.get("sql"), item.get("parameters", [])
    try:
        valid_text = isinstance(text, str) and 0 < len(text.encode()) <= _SQL_LIMIT
        valid_params = (
            isinstance(params, list)
            and len(params) <= 128
            and all(
                value is None
                or type(value) is int
                and -(2**63) <= value < 2**63
                or type(value) is float
                and math.isfinite(value)
                or isinstance(value, str)
                and len(value.encode()) <= _VALUE_LIMIT
                for value in params
            )
        )
    except UnicodeError:
        valid_text = valid_params = False
    if not valid_text or not valid_params or _EMPTY.fullmatch(text):
        raise PageDataError("sql_invalid", index)
    return text, params


def _cell(value):
    if isinstance(value, bytes) or isinstance(value, float) and not math.isfinite(value):
        raise PageDataError("sql_result_type")
    return value


def _execute(path, operations, *, read_only=False, stopped=lambda: False, redact=lambda x: x):
    if not isinstance(operations, dict) or set(operations) - {"statements", "transaction"}:
        raise PageDataError("sql_invalid")
    statements, atomic = operations.get("statements"), operations.get("transaction", False)
    if (
        type(atomic) is not bool
        or not isinstance(statements, list)
        or not 1 <= len(statements) <= (_STATEMENT_LIMIT if atomic and not read_only else 1)
        or read_only
        and atomic
    ):
        raise PageDataError("sql_invalid")
    prepared = [_check_statement(item, i) for i, item in enumerate(statements)]
    deadline = time.monotonic() + 1

    def expired():
        return stopped() or time.monotonic() >= deadline

    size = count = 0
    results = []
    with _connect(path, read_only=read_only) as db:
        db.set_progress_handler(expired, 1000)
        # Even a single write rolls back if collection or validation of RETURNING fails.
        db.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
        db.set_authorizer(_authorizer("read" if read_only else "write"))
        for index, (text, params) in enumerate(prepared):
            try:
                if expired():
                    raise PageDataError("sql_timeout")
                with closing(db.execute(text, params)) as cursor:
                    columns = redact([col[0] for col in cursor.description or ()])
                    rows = []
                    size += len(json.dumps(columns))
                    for row in cursor:
                        count += 1
                        row = redact([_cell(cell) for cell in row])
                        size += len(json.dumps(row)) + 2
                        if count > _ROW_LIMIT or size > _RESULT_LIMIT:
                            raise PageDataError("sql_result_limit")
                        rows.append(row)
                    if size > _RESULT_LIMIT:
                        raise PageDataError("sql_result_limit")
                    results.append(
                        {"columns": columns, "rows": rows, "changes": max(cursor.rowcount, 0)}
                    )
            except sql.Error as exc:
                raise _sqlite_error(exc, index) from None
            except PageDataError as exc:
                raise PageDataError(exc.code, index) from None
        if expired():
            raise PageDataError("sql_timeout", len(prepared) - 1)
        db.set_authorizer(None)
        db.commit()
    return {"results": results}


def _split(text, deadline):
    start = 0
    for match in re.finditer(";", text):
        end = match.end()
        if end - start > _SQL_LIMIT or time.monotonic() >= deadline:
            raise PageDataError("migration_invalid")
        part = text[start:end]
        if sql.complete_statement(part):
            if not _EMPTY.fullmatch(part):
                yield part
            start = end
    tail = text[start:]
    if not _EMPTY.fullmatch(tail):
        if not sql.complete_statement(tail + "\n;"):
            raise PageDataError("migration_invalid")
        yield tail


def _ledger(db):
    if not db.execute(
        "SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'", (_LEDGER,)
    ).fetchone():
        return {}
    return dict(db.execute(f"SELECT filename, sha256 FROM {_LEDGER}"))


class PageData:
    def __init__(self, root: Path, gate):
        self.root = root.resolve() / "pages"
        self.gate = gate

    def _safe_path(self, path):
        # Check parents first: lstat does not follow the last component, but follows parents.
        parent = self.root.parent
        entry = parent
        try:
            for part in path.relative_to(parent).parts:
                entry /= part
                if stat.S_ISLNK(entry.lstat().st_mode):
                    raise PageDataError("sql_unsafe_path")
        except FileNotFoundError:
            pass  # The file or a parent may not exist yet.
        except OSError:
            raise PageDataError("sql_unsafe_path") from None
        return path

    def _path(self, page):
        if not re.fullmatch(r"[a-z0-9_-]{1,64}", page):
            raise PageDataError("sql_invalid_page")
        return self._safe_path(self.root / page / "data.sqlite3")

    def execute(self, call, operations):
        if not call.sql or not self.gate.registered(call.page, call.task) or call.stopped():
            raise PageDataError("sql_not_granted")
        return _execute(self._path(call.page), operations, stopped=call.stopped)

    def query(self, page, statement, *, redact=lambda x: x):
        path = self._path(page)
        if not path.is_file():
            raise PageDataError("sql_no_database")
        return _execute(path, {"statements": [statement]}, read_only=True, redact=redact)

    @staticmethod
    def digests(migrations):
        return {
            name: hashlib.sha256(text.encode()).hexdigest() for name, text in migrations.items()
        }

    def ledger(self, page):
        path = self._path(page)
        if not path.is_file():
            raise PageDataError("sql_no_database")
        # Opening read-write lets SQLite roll back a hot journal before reading the ledger.
        with _connect(path) as db:
            return _ledger(db)

    def _pending(self, db, migrations):
        ledger = _ledger(db)
        pending = {}
        last = max((name[: len("migrations/0000")] for name in ledger), default="")
        for name, digest in self.digests(migrations).items():
            if name in ledger:
                if ledger[name] != digest:
                    raise PageDataError("migration_digest_changed", migration=name)
            elif name[: len("migrations/0000")] <= last:
                raise PageDataError("migration_out_of_order", migration=name)
            else:
                pending[name] = digest
        return pending

    def _apply(self, path, migrations, expected=None):
        deadline = time.monotonic() + 5
        with _connect(path) as db:
            db.set_progress_handler(lambda: time.monotonic() >= deadline, 1000)
            db.execute("BEGIN IMMEDIATE")
            pending = self._pending(db, migrations)
            if expected is not None and pending != expected:
                raise PageDataError("migration_ledger_changed")
            db.execute(
                f"CREATE TABLE IF NOT EXISTS {_LEDGER}("
                "filename TEXT PRIMARY KEY, sha256 TEXT NOT NULL)"
            )
            for name, digest in pending.items():
                db.set_authorizer(_authorizer("migration"))
                try:
                    statements = list(_split(migrations[name], deadline))
                    if not statements or len(statements) > 256:
                        raise PageDataError("migration_invalid")
                    for index, text in enumerate(statements):
                        if time.monotonic() >= deadline:
                            raise PageDataError("sql_timeout", index)
                        try:
                            with closing(db.execute(text)):
                                pass
                        except sql.Error as exc:
                            raise _sqlite_error(exc, index) from None
                except PageDataError as exc:
                    raise PageDataError(exc.code, exc.statement_index, name) from None
                db.set_authorizer(None)
                db.execute(f"INSERT INTO {_LEDGER} VALUES (?,?)", (name, digest))
            db.commit()
            return pending

    def _backup(self, source, target):
        self._safe_path(source)
        self._safe_path(target)
        try:
            with closing(sql.connect(target, timeout=5)) as dest:
                if source.exists():
                    with _connect(source, read_only=True) as live:
                        deadline = time.monotonic() + 5

                        def progress(status, remaining, total):
                            if time.monotonic() >= deadline:
                                raise PageDataError("sql_backup_timeout")

                        live.backup(dest, pages=128, progress=progress, sleep=0.05)
                else:
                    dest.execute("PRAGMA user_version=0")
            for path in (target, target.parent):
                fd = os.open(path, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
        except (sql.Error, OSError):
            raise PageDataError("sql_backup_failed") from None

    def test_migrations(self, page, migrations):
        live = self._path(page)
        try:
            with tempfile.TemporaryDirectory(prefix="copy-", dir=live.parent) as directory:
                copy = Path(directory) / "data.sqlite3"
                self._backup(live, copy)
                self._apply(copy, migrations)
        except OSError:
            raise PageDataError("sql_backup_failed") from None

    def snapshot(self, page, snapshot, migrations):
        live = self._path(page)
        path = self._snapshot_path(page, snapshot)
        try:
            path.parent.mkdir(mode=0o700, exist_ok=True)
        except OSError:
            raise PageDataError("sql_backup_failed") from None
        if not live.exists():
            with _connect(live) as db:
                db.execute("PRAGMA user_version=0")
        self._backup(live, path)
        # Opening read-write lets SQLite roll back a hot journal before reading the ledger.
        with _connect(path) as db:
            return _ledger(db), self._pending(db, migrations)

    def _snapshot_path(self, page, snapshot):
        if not re.fullmatch(r"[a-f0-9]{32}", snapshot):
            raise PageDataError("sql_backup_failed")
        return self._safe_path(self._path(page).parent / "snapshots" / f"{snapshot}.sqlite3")

    def apply(self, page, migrations, pending):
        self._apply(self._path(page), migrations, pending)

    def restore_snapshot(self, page, snapshot, expected):
        path = self._snapshot_path(page, snapshot)
        with _connect(path, read_only=True) as db:
            if _ledger(db) != expected or db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise PageDataError("sql_backup_failed")
        self._backup(path, self._path(page))
        if self.ledger(page) != expected:
            raise PageDataError("sql_backup_failed")
