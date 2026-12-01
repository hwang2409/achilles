import hashlib
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime
from threading import Barrier
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from cronsim import CronSim

from achilles.page_jobs import PageJobs
from achilles.page_package import validate_files
from achilles.page_runtime import PageRuntimeError
from achilles.page_schedule import next_cron, next_run
from achilles.page_secrets import SecretRedactor
from achilles.pages import PageStore
from achilles.validation import ValidationError

INTERVAL = {"name": "pulse", "job": "work", "interval_seconds": 60}
CRON = {"name": "calendar", "job": "work", "cron": "* * * * *", "timezone": "UTC"}
START = datetime.fromisoformat("2026-01-01T00:00:00+00:00").timestamp()


def package(*schedules, migrations=None):
    migrations = migrations or {}
    return {
        "src/Page.tsx": "/* synthetic */",
        "server/main.ts": "export const work = () => null;",
        "package.json": '{"dependencies":{}}',
        "page.json": json.dumps(
            {
                "format_version": 1,
                "client": "src/Page.tsx",
                "server": "server/main.ts",
                "jobs": [{"name": "work", "export": "work"}],
                "schedules": schedules,
                "migrations": list(migrations),
                "capabilities": ["sql"] if migrations else [],
            }
        ),
        **migrations,
    }


def queue(store):
    return PageJobs(SimpleNamespace(store=store))


def keys(store):
    with closing(store._connect()) as db:
        return sorted(row[0] for row in db.execute("SELECT idempotency_key FROM page_job"))


def stored(*plain):
    # Enqueue stores keys only as hashes, since a key may carry a secret value.
    return sorted("\n" + hashlib.sha256(key.encode()).hexdigest() for key in plain)


@pytest.fixture
def scheduled(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "achilles.pages.build_page",
        lambda *a, **k: dict(
            digest="synthetic", size=1, dependencies={}, resolved_dependencies={}, lockfile=""
        ),
    )
    clock = SimpleNamespace(now=START)
    store = PageStore(tmp_path, clock=lambda: clock.now)
    store.set_create_mode("home", True)
    return store, clock


def test_exact_keys_and_restart_coalescing_with_two_contenders(scheduled):
    store, clock = scheduled
    assert store.write_page("home", files=package(INTERVAL, CRON))["revision"] == 1
    first = queue(store)
    clock.now += 59
    first.tick_schedules()
    assert keys(store) == []
    clock.now += 1
    first.tick_schedules()
    first.tick_schedules()
    assert keys(store) == stored(
        "schedule:calendar:2026-01-01T00:01:00Z",
        "schedule:pulse:2026-01-01T00:01:00Z",
    )
    with store.transaction() as db:
        db.execute("UPDATE page_job SET status='succeeded'")
    clock.now += 3601
    restarted = PageStore(store.root, clock=store.clock)
    second = queue(restarted)
    assert second.list_schedules("home") == first.list_schedules("home")
    barrier = Barrier(2)

    def tick(worker):
        barrier.wait(timeout=5)
        worker.tick_schedules()

    with ThreadPoolExecutor(2) as pool:
        list(pool.map(tick, [first, second]))
    assert keys(store) == stored(
        "schedule:calendar:2026-01-01T00:01:00Z",
        "schedule:calendar:2026-01-01T00:02:00Z",
        "schedule:pulse:2026-01-01T00:01:00Z",
        "schedule:pulse:2026-01-01T00:02:00Z",
    )
    schedules = second.list_schedules("home")
    assert {row["next_run_at"] for row in schedules} == {"2026-01-01T01:02:00Z"}
    assert {row["last_run_at"] for row in schedules} == {"2026-01-01T00:02:00Z"}
    with closing(store._connect()) as db:
        assert (
            db.execute("SELECT count(*) FROM page_event WHERE kind='schedule'").fetchone()[0] == 4
        )


def test_schedule_rows_redact_values_not_keys(scheduled, monkeypatch):
    store, _clock = scheduled
    store.write_page("home", files=package(INTERVAL))
    short = SecretRedactor(["interval_", "pul"])
    monkeypatch.setattr(store.secrets, "redactor", lambda *_args: short)
    (row,) = queue(store).list_schedules("home")
    assert row["interval_seconds"] == 60
    assert row["name"] == "[redacted]se"


def test_job_insert_and_cursor_rollback_together(scheduled):
    store, clock = scheduled
    store.write_page("home", files=package(INTERVAL))
    jobs = queue(store)
    prior = jobs.list_schedules("home")
    with store.transaction() as db:
        db.execute("""CREATE TRIGGER fail_cursor BEFORE UPDATE ON page_schedule
                      BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END""")
    clock.now += 60
    with pytest.raises(sqlite3.IntegrityError, match="synthetic write failure"):
        jobs.tick_schedules()
    assert keys(store) == []
    assert jobs.list_schedules("home") == prior
    assert all(
        event["kind"] not in {"schedule", "job"} for event in store.page_events("home")["events"]
    )
    with store.transaction() as db:
        db.execute("DROP TRIGGER fail_cursor")
    jobs.tick_schedules()
    assert keys(store) == stored("schedule:pulse:2026-01-01T00:01:00Z")


def test_failed_enqueue_and_changed_removed_restored_declarations(scheduled, monkeypatch):
    store, clock = scheduled
    jobs = queue(store)
    store.write_page("home", files=package(INTERVAL, CRON))
    clock.now += 60

    def unavailable(*args):
        raise PageRuntimeError("job_not_found")

    with monkeypatch.context() as patch:
        patch.setattr(jobs, "_enqueue", unavailable)
        jobs.tick_schedules()
    assert keys(store) == []
    calendar, pulse = jobs.list_schedules("home")
    assert (pulse["last_run_at"], pulse["next_run_at"], pulse["error"]) == (
        "2026-01-01T00:01:00Z",
        "2026-01-01T00:02:00Z",
        "job_not_found",
    )
    assert any(
        (event["kind"], event["state"], event["summary"])
        == ("schedule", "error", "pulse: job_not_found")
        for event in store.page_events("home")["events"]
    )
    clock.now += 10
    store.write_page("home", files=package(INTERVAL, CRON))
    assert jobs.list_schedules("home") == [calendar, pulse]
    store.write_page("home", files=package(INTERVAL | {"interval_seconds": 120}))
    assert jobs.list_schedules("home") == [
        pulse | {"next_run_at": "2026-01-01T00:03:10Z", "interval_seconds": 120},
        calendar | {"enabled": False, "next_run_at": None},
    ]
    clock.now += 120
    jobs.tick_schedules()
    assert keys(store) == stored("schedule:pulse:2026-01-01T00:03:10Z")
    assert jobs.list_schedules("home")[0]["error"] is None
    store.restore_code("home", 1, 3)
    assert jobs.list_schedules("home")[0] == calendar | {"next_run_at": "2026-01-01T00:04:00Z"}


def test_migration_promotion_cannot_publish_only_one_side(scheduled):
    store, _ = scheduled
    jobs = queue(store)
    store.write_page("home", files=package(INTERVAL))
    prior = jobs.list_schedules("home")
    with store.transaction() as db:
        db.execute("""CREATE TRIGGER fail_sync BEFORE INSERT ON page_schedule
                      WHEN NEW.name='calendar'
                      BEGIN SELECT RAISE(ABORT,'synthetic promotion failure'); END""")
    with pytest.raises(ValidationError) as exc:
        store.write_page(
            "home",
            files=package(
                CRON, migrations={"migrations/0001_table.sql": "CREATE TABLE example (id INT);"}
            ),
        )
    assert exc.value.code == "activation_recovery_required"
    assert store.page_code("home")["version"] == 1
    assert jobs.list_schedules("home") == prior
    with store.transaction() as db:
        db.execute("DROP TRIGGER fail_sync")
    restarted = PageStore(store.root, clock=store.clock)
    restarted.recover_activations()
    assert restarted.page_code("home")["version"] == 2
    assert [(row["name"], row["enabled"]) for row in queue(restarted).list_schedules("home")] == [
        ("calendar", True),
        ("pulse", False),
    ]


def test_v9_backup_retains_job_rows(scheduled):
    store, _ = scheduled
    store.write_page("home", files=package())
    job = queue(store).enqueue("home", {"name": "work"})
    with store.transaction() as db:
        db.execute("DROP TABLE page_schedule")
        db.execute("PRAGMA user_version=9")
    migrated = PageStore(store.root)
    assert queue(migrated).inspect("home", job["id"])["status"] == "queued"
    assert queue(migrated).list_schedules("home") == []
    with closing(
        sqlite3.connect(store.root / "achilles.sqlite3.pre-page-schedules-v9.backup")
    ) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 9
        assert db.execute("SELECT id FROM page_job").fetchone()[0] == job["id"]
        assert (
            db.execute("SELECT 1 FROM sqlite_master WHERE name='page_schedule'").fetchone() is None
        )


@pytest.mark.parametrize(
    "schedule",
    [
        CRON | {"cron": "0 0 0 * * *"},
        CRON | {"cron": "0 0 * * SUN"},
        CRON | {"cron": "0 0 L * *"},
        CRON | {"cron": "0 0 5W * *"},
        CRON | {"cron": "0 0 * * 2#1"},
        CRON | {"cron": "0 0 31 2 *"},
        CRON | {"cron": "60 0 * * *"},
        CRON | {"cron": "0 0 * * 8"},
        CRON | {"cron": "*/0 0 * * *"},
        CRON | {"timezone": "+01:00"},
        CRON | {"timezone": "Mars/Nowhere"},
        CRON | {"timezone": None},
        CRON | {"interval_seconds": 60},
        INTERVAL | {"interval_seconds": True},
        INTERVAL | {"interval_seconds": 0},
        INTERVAL | {"job": "absent"},
    ],
)
def test_reject_invalid_manifest(schedule):
    with pytest.raises(ValidationError) as exc:
        validate_files(package(schedule))
    assert exc.value.code == "invalid_manifest"


@pytest.mark.parametrize(
    ("cron", "expected"),
    [
        ("0 9 * * 0", "2026-01-04T09:00:00+00:00"),
        ("0 9 * * 7", "2026-01-04T09:00:00+00:00"),
        ("0 9 */2 * 1", "2026-01-05T09:00:00+00:00"),
        ("0 9 1 * 1", "2026-01-01T09:00:00+00:00"),
        ("0 9 1 * */3", "2026-02-01T09:00:00+00:00"),
        ("0,20-40/10 9 * * *", "2026-01-01T09:00:00+00:00"),
    ],
)
def test_numeric_calendar_matches_cronsim(cron, expected):
    validate_files(package(CRON | {"cron": cron}))
    oracle = CronSim(cron, datetime.fromtimestamp(START, ZoneInfo("UTC")))
    assert (
        next_cron(cron, "UTC", START)
        == next(oracle).timestamp()
        == datetime.fromisoformat(expected).timestamp()
    )


@pytest.mark.parametrize(
    ("cron", "after", "expected"),
    [
        ("30 2 * * *", "2026-03-08T06:59:00+00:00", "2026-03-08T07:00:00+00:00"),
        ("30 2 * * *", "2026-03-08T07:00:00+00:00", "2026-03-09T06:30:00+00:00"),
        ("30 1 * * *", "2026-11-01T04:59:00+00:00", "2026-11-01T05:30:00+00:00"),
        ("30 1 * * *", "2026-11-01T05:30:00+00:00", "2026-11-02T06:30:00+00:00"),
        ("30 1 * * *", "2026-11-01T06:05:00+00:00", "2026-11-02T06:30:00+00:00"),
        ("*/15 * * * *", "2026-03-08T06:45:00+00:00", "2026-03-08T07:00:00+00:00"),
        ("*/15 * * * *", "2026-11-01T05:45:00+00:00", "2026-11-01T06:00:00+00:00"),
    ],
)
def test_dst(cron, after, expected):
    assert (
        next_cron(cron, "America/New_York", datetime.fromisoformat(after).timestamp())
        == datetime.fromisoformat(expected).timestamp()
    )


def test_schedule_keeps_ticking_during_live_attempt(scheduled, monkeypatch):
    import asyncio

    store, clock = scheduled
    store.write_page("home", files=package(INTERVAL))
    jobs = queue(store)

    async def exercise():
        live = asyncio.Event()
        stopped = asyncio.Event()
        queued_again = asyncio.Event()
        loop = asyncio.get_running_loop()
        tick = jobs.tick_schedules

        async def docker_ready():
            pass

        async def attempt(row):
            live.set()
            try:
                await asyncio.wait_for(asyncio.Future(), timeout=10)
            finally:
                stopped.set()

        def observe_tick():
            tick()
            if jobs.list_schedules("home")[0]["next_run_at"] == "2026-01-01T00:03:00Z":
                loop.call_soon_threadsafe(queued_again.set)

        jobs.runtime._ensure_started = docker_ready
        monkeypatch.setattr(jobs, "tick_schedules", observe_tick)
        monkeypatch.setattr(jobs, "_attempt", attempt)
        monkeypatch.setattr("achilles.page_jobs.POLL_SECONDS", 0.01)
        clock.now += 60
        jobs.task = asyncio.create_task(jobs._run())
        try:
            await asyncio.wait_for(live.wait(), 5)
            clock.now += 60
            await asyncio.wait_for(queued_again.wait(), 5)
            # The live occurrence is still queued, so the next one coalesces.
            assert keys(store) == stored("schedule:pulse:2026-01-01T00:01:00Z")
        finally:
            await asyncio.wait_for(jobs.aclose(), 5)
        assert stopped.is_set()

    asyncio.run(exercise())


def test_mcp_and_health_show_only_this_pages_schedule(scheduled, monkeypatch):
    from homes import app
    from starlette.testclient import TestClient
    from test_web import _mcp

    application = app(bind_host="127.0.0.1")
    store = application.app.state.store
    _, clock = scheduled
    store.clock = lambda: clock.now
    store.set_create_mode("home", True)
    peer, *_ = store.create_page("/peer", "Peer", None, "home", [])
    store.write_page("home", files=package(INTERVAL))
    store.write_page(peer["id"], files=package(CRON))
    jobs = queue(store)

    def unavailable(*args):
        raise PageRuntimeError("job_not_found")

    monkeypatch.setattr(jobs, "_enqueue", unavailable)
    clock.now += 60
    jobs.tick_schedules()
    with TestClient(application, client=("127.0.0.1", 1234), base_url="http://127.0.0.1") as client:
        rpc = _mcp(client, store.ensure_credential(peer["id"]))
        assert "list_page_schedules" in {tool["name"] for tool in rpc("tools/list", {})["tools"]}

        def inspect(args):
            return rpc("tools/call", {"name": "list_page_schedules", "arguments": args})

        result = inspect({})
        assert not result.get("isError")
        (row,) = json.loads(result["content"][0]["text"])["schedules"]
        assert row["name"] == "calendar"
        assert row["error"] == "job_not_found"
        assert inspect({"page_id": "home"})["isError"]
        events = f"/api/pages/{peer['id']}/events"
        assert client.get(events).status_code == 403
        authorized = client.get(
            events, headers={"x-achilles-shell": application.app.state.shell_token}
        )
        assert authorized.status_code == 200
        assert authorized.json()["schedules"] == [row]
        assert any(
            event["kind"] == "schedule" and event["state"] == "error"
            for event in authorized.json()["events"]
        )


def test_interval_coalesces_past_exact_boundary_despite_float_rounding():
    first_due = 2147483630.0000002
    now = first_due + INTERVAL["interval_seconds"]
    assert next_run(INTERVAL, now, anchor=first_due) == first_due + 120


def test_broken_schedule_fails_alone_and_job_loop_keeps_running(scheduled, monkeypatch):
    import asyncio

    store, clock = scheduled
    store.write_page("home", files=package(INTERVAL, CRON))
    with store.transaction() as db:
        # Host tzdata can drop a zone after the declaration passed validation.
        db.execute("UPDATE page_schedule SET timezone='Synthetic/Dropped' WHERE name='calendar'")
    jobs = queue(store)

    async def exercise():
        ticked = asyncio.Event()
        loop = asyncio.get_running_loop()
        tick = jobs.tick_schedules
        count = 0

        def observe_tick():
            nonlocal count
            tick()
            count += 1
            if count == 2:
                loop.call_soon_threadsafe(ticked.set)

        async def docker_ready():
            pass

        async def attempt(row):
            return False

        jobs.runtime._ensure_started = docker_ready
        monkeypatch.setattr(jobs, "tick_schedules", observe_tick)
        monkeypatch.setattr(jobs, "_attempt", attempt)
        monkeypatch.setattr("achilles.page_jobs.POLL_SECONDS", 0.01)
        clock.now += 60
        jobs.task = asyncio.create_task(jobs._run())
        try:
            waiter = asyncio.create_task(ticked.wait())
            await asyncio.wait({jobs.task, waiter}, timeout=5, return_when="FIRST_COMPLETED")
            waiter.cancel()
            assert not jobs.task.done(), "job loop stopped on one broken schedule"
        finally:
            jobs.task.cancel()
            with pytest.raises(BaseException):
                await asyncio.wait_for(jobs.task, 5)

    asyncio.run(exercise())
    assert keys(store) == stored("schedule:pulse:2026-01-01T00:01:00Z")
    pulse, calendar = jobs.list_schedules("home")
    assert (calendar["enabled"], calendar["error"]) == (False, "schedule_invalid")
    assert (pulse["enabled"], pulse["error"]) == (True, None)
    assert any(
        (event["kind"], event["state"], event["summary"])
        == ("schedule", "error", "calendar: schedule_invalid")
        for event in store.page_events("home")["events"]
    )
    # A later activation recomputes a disabled schedule from the declaration.
    store.write_page("home", files=package(INTERVAL, CRON))
    assert all(row["enabled"] for row in jobs.list_schedules("home"))


def test_restoring_a_revision_with_a_dropped_zone_disables_only_that_schedule(scheduled):
    store, _ = scheduled
    store.write_page("home", files=package(INTERVAL, CRON))
    store.write_page("home", files=package(INTERVAL))
    with store.transaction() as db:
        # Host tzdata can drop a zone that the old revision's validation accepted.
        files = json.loads(
            db.execute("SELECT files FROM code_revision WHERE version=1").fetchone()[0]
        )
        files["page.json"] = files["page.json"].replace('"UTC"', '"Synthetic/Dropped"')
        db.execute("UPDATE code_revision SET files=? WHERE version=1", (json.dumps(files),))
    store.restore_code("home", 1, 2)
    pulse, calendar = queue(store).list_schedules("home")
    assert (calendar["enabled"], calendar["error"]) == (False, "schedule_invalid")
    assert (pulse["enabled"], pulse["error"]) == (True, None)


def test_schedule_faster_than_its_job_coalesces_instead_of_queueing(scheduled):
    store, clock = scheduled
    store.write_page("home", files=package(INTERVAL))
    jobs = queue(store)
    clock.now += 60
    jobs.tick_schedules()
    for status in ("queued", "running"):
        with store.transaction() as db:
            db.execute("UPDATE page_job SET status=?", (status,))
        clock.now += 60
        jobs.tick_schedules()
        assert keys(store) == stored("schedule:pulse:2026-01-01T00:01:00Z")
    assert jobs.list_schedules("home")[0]["next_run_at"] == "2026-01-01T00:04:00Z"
    summaries = [
        e["summary"] for e in store.page_events("home")["events"] if e["kind"] == "schedule"
    ]
    assert summaries.count("pulse: coalesced, previous work still active") == 2
    with store.transaction() as db:
        db.execute("UPDATE page_job SET status='succeeded'")
    clock.now += 60
    jobs.tick_schedules()
    assert keys(store) == stored(
        "schedule:pulse:2026-01-01T00:01:00Z",
        "schedule:pulse:2026-01-01T00:04:00Z",
    )


def test_open_activation_holds_ticks_until_it_settles(scheduled):
    store, clock = scheduled
    store.write_page("home", files=package(INTERVAL))
    jobs = queue(store)
    with store.transaction() as db:
        db.execute(
            "INSERT INTO activation_intent VALUES('home',1,1,'{}','{}','synthetic','prepared')"
        )
    clock.now += 60
    jobs.tick_schedules()
    assert keys(store) == []
    assert jobs.list_schedules("home")[0]["next_run_at"] == "2026-01-01T00:01:00Z"
    with store.transaction() as db:
        db.execute("DELETE FROM activation_intent")
    jobs.tick_schedules()
    assert keys(store) == stored("schedule:pulse:2026-01-01T00:01:00Z")
