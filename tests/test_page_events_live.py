import homes
import pytest
from starlette.testclient import TestClient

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
    app = homes.app(bind_host="127.0.0.1")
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


def test_live_events_require_matching_origin_bearer_revision_and_cursor(stream):
    store, get = stream
    append(store, 0, 1)
    other = {"authorization": f"Bearer {store.ensure_credential('other')}"}
    home = {"authorization": f"Bearer {store.ensure_credential('home')}"}
    assert get(headers={}).status_code == 401
    assert get(headers=other).status_code == 403
    assert get(headers=home | {"origin": "null"}).status_code == 403
    assert get(revision=2).status_code == 409
    cursor = get("other").json()["cursor"]
    assert get(after=cursor).status_code == 400
    assert get(after="1").status_code == 400
    assert [event["page_id"] for event in get().json()["events"]] == ["home"]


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
