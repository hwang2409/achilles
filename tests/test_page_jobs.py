import asyncio
import json
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from types import SimpleNamespace

import pytest

from achilles.page_jobs import ATTEMPT_SECONDS, LEASE_MARGIN, PageJobs, _Lease
from achilles.page_runtime import PageRuntime, PageRuntimeError
from achilles.pages import PageStore


def revision(store, version, *, sql=False):
    manifest = {
        "jobs": [{"name": "count", "export": "count", "max_attempts": 2}],
        "capabilities": ["sql"] if sql else [],
    }
    with store.transaction() as db:
        db.execute(
            "INSERT INTO code_revision(page_id,version,source,dependencies,files,created_at) "
            "VALUES('home',?,'','{}',?,'then')",
            (version, json.dumps({"page.json": json.dumps(manifest)})),
        )
        db.execute("UPDATE page SET active_code_revision=? WHERE id='home'", (version,))


@pytest.fixture
def jobs(tmp_path):
    store = PageStore(tmp_path)
    revision(store, 1, sql=True)
    return PageJobs(PageRuntime(store, "127.0.0.1"))


def test_v8_backup_preserves_data(tmp_path):
    store = PageStore(tmp_path)
    revision(store, 1)
    with store.transaction() as db:
        db.execute("DROP TABLE page_job")
        db.execute("PRAGMA user_version=8")
    migrated = PageStore(tmp_path)
    assert migrated.page_code("home")["version"] == 1
    with closing(sqlite3.connect(tmp_path / "achilles.sqlite3.pre-page-jobs-v8.backup")) as backup:
        assert backup.execute("PRAGMA user_version").fetchone()[0] == 8
        assert backup.execute("SELECT active_code_revision FROM page").fetchone()[0] == 1
    with closing(migrated._connect()) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 12
        assert db.execute("SELECT count(*) FROM page_job").fetchone()[0] == 0


def test_contenders_deduplicate_and_claim_once(jobs):
    args = {"name": "count", "input": {"number": 3}, "idempotency_key": "workshop-3"}
    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(lambda _: jobs.enqueue("home", args), range(2))
        assert first == second
        (row,) = jobs._ready()
        leases = [_Lease(jobs, row), _Lease(jobs, row)]
        assert sorted(pool.map(lambda lease: lease._claim(), leases)) == [False, True]
    current = jobs.inspect("home", first["id"])
    assert (current["attempt"], current["status"], current["input"]) == (
        1,
        "running",
        args["input"],
    )
    assert current["lease_expires_at"] > time.time() + ATTEMPT_SECONDS + LEASE_MARGIN - 1
    assert len(jobs.list("home")) == 1


def test_live_fence_cancel_and_restart(jobs):
    receipt = jobs.enqueue("home", {"name": "count"})
    lease = _Lease(jobs, jobs._ready()[0])
    assert lease._claim()
    call = SimpleNamespace(job=lease, stopped=lambda: False, page="home", task=None)
    with jobs.store.transaction() as db:
        db.execute("UPDATE page_job SET lease_expires_at=?", (time.time() + 5,))
    assert lease.check(True)
    assert jobs.inspect("home", receipt["id"])["lease_expires_at"] > time.time() + 900
    with jobs.store.transaction() as db:
        db.execute("UPDATE page_job SET lease_expires_at=0")
    assert not lease.check(True)
    with pytest.raises(PageRuntimeError, match="^job_lease_lost$"):
        jobs.capability(call, {"enqueue_job": {"name": "count"}})
    assert not jobs._ready()  # expiry alone cannot reclaim a possibly live child
    jobs._recover()  # called by the scheduler only after the exact Docker sweep
    record = jobs.inspect("home", receipt["id"])
    assert (record["status"], record["attempt"], record["error"]) == (
        "queued",
        1,
        "job_interrupted",
    )
    with jobs.store.transaction() as db:
        db.execute("UPDATE page_job SET available_at=0")
    successor = _Lease(jobs, jobs._ready()[0])
    assert successor._claim()
    lease.finish(None, "old result")
    assert jobs.inspect("home", receipt["id"])["status"] == "running"
    assert jobs.cancel("home", receipt["id"])["status"] == "cancelled"
    successor.finish(None, "late result")
    assert jobs.inspect("home", receipt["id"])["output"] is None


def test_old_sql_job_fails_before_starting_a_child(jobs):
    receipt = jobs.enqueue("home", {"name": "count"})
    revision(jobs.store, 2)
    assert asyncio.run(jobs._attempt(jobs._ready()[0]))
    assert not jobs.runtime.runners
    row = jobs.inspect("home", receipt["id"])
    assert (row["status"], row["error"], row["attempt"]) == ("failed", "revision_schema_stale", 1)
    assert any(
        e["kind"] == "job" and e["trace_id"] == row["trace_id"]
        for e in jobs.store.page_events("home")["events"]
    )


def test_job_tools_over_mcp(tmp_path):
    from homes import app
    from starlette.testclient import TestClient
    from test_web import _mcp

    application = app()
    store = application.app.state.store
    revision(store, 1)
    with TestClient(application, client=("127.0.0.1", 1234)) as client:
        rpc = _mcp(client, store.ensure_credential("home"))
        assert "inspect_page_job" in {tool["name"] for tool in rpc("tools/list", {})["tools"]}

        def call(name, args):
            result = rpc("tools/call", {"name": name, "arguments": args})
            assert not result.get("isError"), result
            return json.loads(result["content"][0]["text"])

        receipt = call("run_page_job", {"name": "count", "input": {"sample": True}})
        assert call("inspect_page_job", {"id": receipt["id"]})["error"] is None
        assert call("list_page_jobs", {})["jobs"][0]["id"] == receipt["id"]
        assert call("cancel_page_job", {"id": receipt["id"]})["status"] == "cancelled"


def test_saturated_runtime_does_not_claim_job(jobs):
    from achilles.page_runtime import _ACTIVE

    receipt = jobs.enqueue("home", {"name": "count"})
    assert _ACTIVE.acquire(blocking=False)
    try:
        assert _ACTIVE.acquire(blocking=False)
        try:
            assert not asyncio.run(jobs._attempt(jobs._ready()[0]))
        finally:
            _ACTIVE.release()
    finally:
        _ACTIVE.release()
    row = jobs.inspect("home", receipt["id"])
    assert (row["status"], row["attempt"], row["lease_expires_at"]) == ("queued", 0, None)


def test_failing_jobs_counts_names_whose_newest_finished_run_failed(jobs):
    def finish(name, status, at):
        receipt = jobs.enqueue("home", {"name": "count"})
        with jobs.store.transaction() as db:
            db.execute(
                "UPDATE page_job SET name=?,status=?,created_at=? WHERE id=?",
                (name, status, at, receipt["id"]),
            )

    assert jobs.store.failing_jobs("home") == 0
    finish("a", "failed", 1)
    finish("a", "succeeded", 2)  # recovered
    finish("b", "succeeded", 1)
    finish("b", "failed", 2)
    finish("b", "queued", 3)  # a pending retry does not clear the failure
    assert jobs.store.failing_jobs("home") == 1
    assert jobs.store.pages()[0][0]["failing_jobs"] == 1
