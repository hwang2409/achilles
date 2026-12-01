import json
import secrets
from types import SimpleNamespace

import homes
import pytest
from starlette.testclient import TestClient

from achilles.page_jobs import PageJobs, _Lease
from achilles.page_runtime import PageRuntime, PageRuntimeError
from achilles.pages import PAGE_EVENT_LIMIT, PageStore, append_page_event


@pytest.fixture
def stream(monkeypatch, tmp_path):
    monkeypatch.setenv("ACHILLES_HOME", str(tmp_path))
    store = PageStore(tmp_path)
    with store.transaction() as db:
        db.execute(
            "INSERT INTO page(id,route,title,created_at,updated_at) "
            "VALUES('other','/other','other','then','then')"
        )
        db.execute("UPDATE page SET active_code_revision=1")
    # Keep runtime recovery from settling the job leases these tests claim directly.
    app = homes.app()
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 1234)) as client:

        def get(page="home", *, after=None, headers=None, revision=1):
            if headers is None:
                headers = {"authorization": f"Bearer {store.ensure_credential(page)}"}
            if after is not None:
                headers = headers | {"x-achilles-event-cursor": after}
            return client.get(
                f"/api/pages/{page}/events/live", params={"revision": revision}, headers=headers
            )

        yield store, get


def append(store, start, stop):
    with store.transaction() as db:
        for n in range(start, stop):
            for page in ("home", "other"):
                append_page_event(db, page, 1, kind="job", state="info", summary=f"{page}:{n}")


def test_live_events_require_matching_origin_bearer_and_revision(stream):
    store, get = stream
    append(store, 0, 1)
    other = {"authorization": f"Bearer {store.ensure_credential('other')}"}
    home = {"authorization": f"Bearer {store.ensure_credential('home')}"}
    assert get(headers={}).status_code == 401
    assert get(headers=other).status_code == 403
    assert get(headers=home | {"origin": "null"}).status_code == 403
    assert get(revision=2).status_code == 409
    for bad in ("0", "1.f", "9" * 20):
        assert get(after=bad).status_code == 400
    assert [event["page_id"] for event in get().json()["events"]] == ["home"]
    # A cursor is a plain id, and the query stays scoped to the bearer's page.
    foreign = get("other").json()["cursor"]
    append(store, 1, 2)
    assert [event["summary"] for event in get(after=foreign).json()["events"]] == ["home:1"]


def test_live_replay_is_ordered_bounded_and_resets_after_retention_gap(stream):
    store, get = stream
    append(store, 0, 1)
    cursor = get().json()["cursor"]
    # No connection is waiting while this burst is written; the table is the only backlog.
    append(store, 1, 41)
    seen = []
    for size in (16, 16, 8):
        batch = get(after=cursor).json()
        assert len(batch["events"]) == size
        assert all(event["type"] == "event" for event in batch["events"])
        seen.extend(batch["events"])
        cursor = batch["cursor"]
    assert [event["summary"] for event in seen] == [f"home:{n}" for n in range(1, 41)]
    ids = [int(event["id"]) for event in seen]
    assert ids == sorted(set(ids))
    append(store, 41, 41 + PAGE_EVENT_LIMIT + 1)
    batch = get(after=cursor).json()
    reset, *rows = batch["events"]
    assert reset == {"type": "reset", "page_id": "home", "oldest_id": rows[0]["id"]}
    assert len(rows) == 16 and rows[0]["summary"] == "home:42"
    assert get(after=batch["cursor"]).json()["events"][0]["summary"] == "home:58"


def test_job_progress_and_logs_stream_redacted_with_one_trace(stream, monkeypatch):
    store, get = stream
    monkeypatch.setattr(store.activation, "registered", lambda page, task: True)
    manifest = {"jobs": [{"name": "build", "export": "build"}], "secrets": ["API_KEY"]}
    with store.transaction() as db:
        db.execute(
            "INSERT INTO code_revision(page_id,version,source,dependencies,files,created_at) "
            "VALUES('home',1,'','{}',?,'then')",
            (json.dumps({"page.json": json.dumps(manifest)}),),
        )
    value = f"test:{secrets.token_hex(8)}"
    store.change_page_secret("home", "API_KEY", value=value)
    jobs = PageJobs(PageRuntime(store, "127.0.0.1"))
    receipt = jobs.enqueue("home", {"name": "build"})
    lease = _Lease(jobs, jobs._ready()[0])
    assert lease._claim()
    call = SimpleNamespace(job=lease, stopped=lambda: False, page="home", task=None, redactor=None)
    with pytest.raises(PageRuntimeError, match="^invalid_job_progress$"):
        jobs.capability(call, {"job_progress": 101})
    assert jobs.capability(call, {"job_progress": 60}) == {"results": None}
    lease.logs.append(f"key={value}")  # host-collected text that reached the store unmasked
    lease.finish(None, "done")
    body = get().text
    assert value not in body
    job = [event for event in json.loads(body)["events"] if event["kind"] == "job"]
    assert [event["summary"] for event in job] == [
        "build: queued",
        "build: running",
        "build: progress 60%",
        "build: succeeded",
    ]
    assert {event["trace_id"] for event in job} == {receipt["trace_id"]}
    assert job[-1]["detail"].endswith("key=[redacted]")


def test_chatty_progress_keeps_page_history_and_live_cursor(stream, monkeypatch):
    store, get = stream
    monkeypatch.setattr(store.activation, "registered", lambda page, task: True)
    manifest = {"jobs": [{"name": "build", "export": "build"}]}
    with store.transaction() as db:
        db.execute(
            "INSERT INTO code_revision(page_id,version,source,dependencies,files,created_at) "
            "VALUES('home',1,'','{}',?,'then')",
            (json.dumps({"page.json": json.dumps(manifest)}),),
        )
    append(store, 0, 1)
    jobs = PageJobs(PageRuntime(store, "127.0.0.1"))
    jobs.enqueue("home", {"name": "build"})
    lease = _Lease(jobs, jobs._ready()[0])
    assert lease._claim()
    call = SimpleNamespace(job=lease, stopped=lambda: False, page="home", task=None, redactor=None)
    jobs.capability(call, {"job_progress": 0})
    cursor = get().json()["cursor"]
    for percent in range(1, 101):
        jobs.capability(call, {"job_progress": percent})
    history = [event["summary"] for event in store.page_events("home")["events"]]
    assert history == ["build: progress 100%", "build: running", "build: queued", "home:0"]
    assert [event["summary"] for event in get(after=cursor).json()["events"]] == [
        "build: progress 100%"
    ]
