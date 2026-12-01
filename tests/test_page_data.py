import asyncio
import json
import sqlite3
import subprocess
import sys
import threading
from contextlib import closing, nullcontext
from functools import partial
from types import SimpleNamespace

import pytest

from achilles.page_activation import ActivationError
from achilles.page_data import PageDataError
from achilles.pages import PageStore
from achilles.validation import ValidationError

INIT = "migrations/0001_init.sql"
NEXT = "migrations/0002_more.sql"
LAST = "migrations/0003_last.sql"
INITIAL = {
    INIT: """-- comment ;
CREATE TABLE items (name TEXT UNIQUE);
/* another ; comment */ INSERT INTO items VALUES ('hello; world'); -- tail ;
"""
}
MORE = {
    NEXT: "INSERT INTO items VALUES ('second');",
    LAST: "ALTER TABLE items ADD COLUMN price INT",
}


def package(migrations):
    return {
        "page.json": json.dumps(
            {
                "format_version": 1,
                "client": "src/Page.tsx",
                "capabilities": ["sql"],
                "migrations": list(migrations),
            }
        ),
        "package.json": '{"dependencies":{}}',
        "src/Page.tsx": "/* synthetic */",
        **migrations,
    }


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "achilles.pages.build_page",
        lambda *a, **k: {
            "digest": "synthetic",
            "size": 1,
            "dependencies": {},
            "resolved_dependencies": {},
            "lockfile": "",
        },
    )
    store = PageStore(tmp_path)
    assert store.write_page("home", files=package(INITIAL))["revision"] == 1
    return store


def execute(store, *statements, transaction=False):
    async def invoke():
        call = SimpleNamespace(
            page="home", task=asyncio.current_task(), sql=True, stopped=lambda: False
        )
        return store.data.execute(call, {"statements": statements_list, "transaction": transaction})

    statements_list = [{"sql": text} if isinstance(text, str) else text for text in statements]
    return asyncio.run(store.activation.run("home", invoke))["results"]


@pytest.mark.parametrize(
    "text",
    [
        "ATTACH DATABASE 'other.sqlite3' AS other",
        "DETACH DATABASE main",
        "SELECT load_extension('example')",
        "PRAGMA writable_schema=ON",
        "PRAGMA journal_mode=OFF",
        "BEGIN",
        "COMMIT",
        "SAVEPOINT outside_transaction",
        "VACUUM INTO 'other.sqlite3'",
        "SELECT * FROM _achilles_migrations",
        "PRAGMA table_info(_ACHILLES_MIGRATIONS)",
        "UPDATE sqlite_master SET sql=NULL",
        "CREATE VIRTUAL TABLE t USING fts5(content)",
    ],
)
def test_runtime_authorizer(store, text):
    with pytest.raises(PageDataError) as error:
        execute(store, text)
    assert error.value.response() == {"error": "sql_denied", "statement_index": 0}
    assert execute(store, "PRAGMA table_info(items)")[0]["rows"][0][1] == "name"


def test_transactions_read_only_and_limits(store):
    with pytest.raises(PageDataError, match="sql_constraint") as error:
        execute(
            store,
            "INSERT INTO items VALUES ('new')",
            "INSERT INTO items VALUES ('new')",
            transaction=True,
        )
    assert error.value.statement_index == 1
    assert store.data.query("home", {"sql": "SELECT * FROM items"})["results"][0]["rows"] == [
        ["hello; world"]
    ]
    for statement, code in {
        "INSERT INTO items VALUES ('no')": "sql_denied",
        "SELECT 1; SELECT 2": "sql_invalid",
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1001) SELECT x FROM n": "sql_result_limit",  # noqa: E501
        "SELECT printf('%0200000d',1) UNION ALL SELECT printf('%0200000d',2) UNION ALL SELECT printf('%0200000d',3)": "sql_result_limit",  # noqa: E501
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT count(*) FROM n": "sql_timeout",  # noqa: E501
    }.items():
        with pytest.raises(PageDataError, match=code):
            store.data.query("home", {"sql": statement})
    with pytest.raises(PageDataError, match="sql_invalid"):
        store.data.query("home", {"sql": "SELECT 1", "page_id": "peer"})
    with pytest.raises(PageDataError, match="sql_not_granted"):
        store.data.execute(SimpleNamespace(page="home", task=None, sql=True), {})
    assert execute(
        store, {"sql": "SELECT name FROM items WHERE name=?", "parameters": ["hello; world"]}
    )[0]["rows"] == [["hello; world"]]


@pytest.mark.parametrize("kind", ["live", "page_dir", "snapshot_dir", "snapshot", "copy"])
def test_sql_rejects_storage_symlinks_before_open(store, monkeypatch, tmp_path, kind):
    page = store.root / "pages/home"
    snapshot = "f" * 32
    target = tmp_path / "symlink-target"
    if kind in {"live", "page_dir"}:
        link = page / "data.sqlite3" if kind == "live" else page
        link.rename(target)
        operation = partial(store.data.query, "home", {"sql": "SELECT 1"})
    elif kind == "copy":
        directory = page / "copy-fixture"
        directory.mkdir()
        link = directory / "data.sqlite3"
        monkeypatch.setattr(
            "achilles.page_data.tempfile.TemporaryDirectory",
            lambda **kwargs: nullcontext(directory),
        )
        operation = partial(store.data.test_migrations, "home", MORE)
    else:
        link = page / "snapshots"
        if kind == "snapshot_dir":
            link.rename(target)
        else:
            link /= f"{snapshot}.sqlite3"
        operation = partial(store.data.snapshot, "home", snapshot, MORE)
    link.symlink_to(target, target_is_directory=target.is_dir())

    def unexpected_connect(*args, **kwargs):
        pytest.fail("SQLite was opened before the storage symlink was refused")

    monkeypatch.setattr(sqlite3, "connect", unexpected_connect)
    with pytest.raises(PageDataError, match="^sql_unsafe_path$"):
        operation()


def test_bad_migration_and_ledger_rules(store):
    live = store.root / "pages/home/data.sqlite3"
    original = live.read_bytes()
    for migrations, code in [
        ({**INITIAL, NEXT: "INSERT INTO items VALUES ('copy only'); nonsense"}, "sql_invalid"),
        ({INIT: "SELECT 1"}, "migration_digest_changed"),
        ({**INITIAL, "migrations/0001_same.sql": "SELECT 1"}, "invalid_manifest"),
        ({NEXT: "SELECT 1", **INITIAL}, "invalid_manifest"),
        ({"migrations/0000_first.sql": "SELECT 1"}, "migration_out_of_order"),
        ({**INITIAL, NEXT: "DROP TABLE _achilles_migrations"}, "sql_denied"),
    ]:
        with pytest.raises(ValidationError) as error:
            store.write_page("home", files=package(migrations))
        assert error.value.code == code
        assert live.read_bytes() == original
        assert store.page_code("home")["version"] == 1
    good = store.write_page("home", files=package({**INITIAL, **MORE}))["revision"]
    restarted = PageStore(store.root)
    assert restarted.page_code("home")["version"] == good
    assert restarted.data.ledger("home") == store.data.digests({**INITIAL, **MORE})
    assert len(list(live.parent.glob("snapshots/*.sqlite3"))) == 2


def test_migrations_create_and_drop_indexes(store):
    # SQLite asks the authorizer for SQLITE_REINDEX while it builds an index.
    indexes = {
        **INITIAL,
        NEXT: "CREATE INDEX items_name ON items(name); CREATE UNIQUE INDEX items_rev ON items(name DESC);",  # noqa: E501
        LAST: "DROP INDEX items_rev",
    }
    assert store.write_page("home", files=package(indexes))["revision"] == 2
    rows = store.data.query("home", {"sql": "PRAGMA index_list(items)"})["results"][0]["rows"]
    assert {row[1] for row in rows} >= {"items_name"}
    assert "items_rev" not in {row[1] for row in rows}
    with pytest.raises(PageDataError, match="sql_denied"):
        execute(store, "CREATE INDEX runtime_index ON items(name)")
    with pytest.raises(PageDataError, match="sql_denied"):
        execute(store, "REINDEX items")


# Use real process exit, not an exception that unwinds transactions and cleans up the page DB.
CRASH = """
import json, os, sys
from pathlib import Path
import achilles.pages as pages
pages.build_page = lambda *a, **k: dict(digest='synthetic', size=1, dependencies={},
                                       resolved_dependencies={}, lockfile='')
root, phase, package = sys.argv[1:]
if phase == 'recover':
    restore = pages.PageData.restore_snapshot
    def stop(self, *args):
        restore(self, *args)
        os._exit(73)
    pages.PageData.restore_snapshot = stop
    pages.PageStore(Path(root)).recover_activations()
else:
    store = pages.PageStore(Path(root))
    if phase == 'before_intent':
        snapshot = store.data.snapshot
        def stop(*args):
            snapshot(*args)
            os._exit(73)
        store.data.snapshot = stop
    elif phase == 'after_intent':
        store.data.apply = lambda *a: os._exit(73)
    elif phase == 'after_commit':
        store._finish_activation = lambda *a: os._exit(73)
    elif phase == 'during_promotion':
        promote = store._promote
        def stop(*args):
            promote(*args)
            os._exit(73)
        store._promote = stop
    store.write_page('home', files=json.loads(package))
raise AssertionError('crash not reached')
"""


def crash(store, phase):
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            CRASH,
            str(store.root),
            phase,
            json.dumps(package({**INITIAL, **MORE})),
        ],
        check=False,
        timeout=10,
    )
    assert result.returncode == 73


def intents(store):
    with closing(store._connect()) as db:
        return db.execute("SELECT * FROM activation_intent").fetchall()


@pytest.mark.parametrize(
    ("phase", "revision"),
    [
        ("before_intent", 1),
        ("after_intent", 1),
        ("after_commit", 2),
        ("during_promotion", 2),
    ],
)
def test_crash_decision_table(store, phase, revision):
    crash(store, phase)
    assert len(intents(store)) == (phase != "before_intent")
    assert store.page_code("home")["version"] == 1
    for _ in range(2):
        recovered = PageStore(store.root)
        recovered.recover_activations()
        assert recovered.page_code("home")["version"] == revision
        assert not intents(recovered)
        assert recovered.data.ledger("home") == store.data.digests(
            INITIAL if revision == 1 else {**INITIAL, **MORE}
        )


@pytest.mark.parametrize("damage", ["partial", "mismatch", "snapshot_missing"])
def test_snapshot_recovery_and_repeated_crash(store, damage):
    crash(store, "after_commit")
    (intent,) = intents(store)
    snapshot = store.root / "pages/home/snapshots" / f"{intent['snapshot']}.sqlite3"
    live = store.root / "pages/home/data.sqlite3"
    with closing(sqlite3.connect(live)) as db, db:
        if damage == "mismatch":
            db.execute("UPDATE _achilles_migrations SET sha256='wrong' WHERE filename=?", (NEXT,))
        else:
            db.execute("DELETE FROM _achilles_migrations WHERE filename=?", (LAST,))
    if damage == "snapshot_missing":
        snapshot.unlink()
        recovered = PageStore(store.root)
        recovered.recover_activations()
        assert len(intents(recovered)) == 1
        with pytest.raises(ActivationError, match="activation_cleanup_failed"):
            with recovered.activation.activate("home"):
                pytest.fail("unverified database admitted")
        with closing(recovered._connect()) as db:
            assert (
                db.execute("SELECT summary FROM page_event ORDER BY id DESC LIMIT 1").fetchone()[0]
                == "activation_recovery_required"
            )
    else:
        crash(store, "recover")
        assert store.data.ledger("home") == store.data.digests(INITIAL)
        assert len(intents(store)) == 1
        recovered = PageStore(store.root)
        recovered.recover_activations()
        assert not intents(recovered)
        assert recovered.data.query("home", {"sql": "SELECT * FROM items"})["results"][0][
            "rows"
        ] == [["hello; world"]]
    assert recovered.page_code("home")["version"] == 1


def test_sql_gate_waits_for_child_cleanup_and_promotion(store, monkeypatch):
    store.activation.grace = 0
    promote_entered = threading.Event()
    promote_release = threading.Event()
    original = store._finish_activation

    def hold(*args):
        promote_entered.set()
        assert promote_release.wait(5)
        original(*args)

    monkeypatch.setattr(store, "_finish_activation", hold)

    async def exercise():
        registered = asyncio.Event()
        cancelling = asyncio.Event()
        cleaned = asyncio.Event()
        finish_cleanup = asyncio.Event()

        async def child():
            try:
                registered.set()
                await asyncio.wait_for(asyncio.Future(), 5)
            finally:
                cancelling.set()
                await asyncio.wait_for(finish_cleanup.wait(), 5)
                cleaned.set()

        old = asyncio.create_task(store.activation.run("home", child))
        writer = None
        try:
            await asyncio.wait_for(registered.wait(), 5)
            writer = asyncio.create_task(
                asyncio.to_thread(
                    store.write_page,
                    "home",
                    files=package({**INITIAL, **MORE}),
                )
            )
            await asyncio.wait_for(cancelling.wait(), 5)
            assert not promote_entered.is_set()
            with pytest.raises(ActivationError, match="activation_in_progress"):
                await store.activation.run("home", child)
            finish_cleanup.set()
            with pytest.raises(ActivationError, match="activation_cancelled"):
                await asyncio.wait_for(old, 5)
            assert await asyncio.to_thread(promote_entered.wait, 5)
            assert cleaned.is_set()
            with pytest.raises(ActivationError, match="activation_in_progress"):
                await store.activation.run("home", child)
            promote_release.set()
            assert (await asyncio.wait_for(writer, 5))["revision"] == 2
        finally:
            finish_cleanup.set()
            promote_release.set()
            await asyncio.wait_for(
                asyncio.gather(old, *([writer] if writer else []), return_exceptions=True), 10
            )

    asyncio.run(exercise())
    assert execute(store, "SELECT price FROM items")[0]["rows"] == [[None], [None]]


def test_second_server_cannot_run_recovery_for_a_live_home(store):
    peer = PageStore(store.root)
    with store.serve_lock():
        with pytest.raises(RuntimeError, match="already being served"), peer.serve_lock():
            pytest.fail("second server acquired the same home")
    with peer.serve_lock():
        peer.recover_activations()
