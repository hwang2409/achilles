import asyncio
import json
import re
import sqlite3
import threading

import homes
import pytest
from starlette.testclient import TestClient

from achilles.pages import PageStore
from achilles.validation import ValidationError


def package():
    return {
        "page.json": json.dumps(
            {
                "format_version": 1,
                "client": "src/Page.tsx",
                "server": "server/handlers.ts",
                "routes": [{"name": "hello", "method": "GET", "path": "/hello", "export": "hello"}],
            }
        ),
        "package.json": '{"dependencies":{}}',
        "src/Page.tsx": "/* client source */",
        "server/handlers.ts": "export async function hello() {}",
    }


@pytest.mark.parametrize(
    ("mutation", "error"),
    [
        ({"../outside.ts": "bad"}, "invalid_path"),
        ({"/tmp/outside.ts": "bad"}, "invalid_path"),
        ({"server/../outside.ts": "bad"}, "invalid_path"),
        ({"src/escape\\path.ts": "bad"}, "invalid_path"),
        ({"page.json": '{"format_version":1,"client":"src/absent.tsx"}'}, "invalid_path"),
        (
            {"page.json": '{"format_version":1,"client":"src/Page.tsx","jobs":[{"name":"bad"}]}'},
            "invalid_manifest",
        ),
        (
            {"page.json": package()["page.json"].replace('"export": "hello"', '"export": "x/y"')},
            "invalid_export",
        ),
        (
            {
                "page.json": json.dumps(
                    {
                        **json.loads(package()["page.json"]),
                        "routes": json.loads(package()["page.json"])["routes"] * 2,
                    }
                )
            },
            "invalid_manifest",
        ),
    ],
)
def test_invalid_package_is_rejected_before_build(monkeypatch, tmp_path, mutation, error):
    def never_build(*args, **kwargs):
        pytest.fail("invalid package reached the build")

    monkeypatch.setattr("achilles.pages.build_page", never_build)
    store = PageStore(tmp_path)
    with pytest.raises(ValidationError) as result:
        store.write_page("home", files=package() | mutation)
    assert result.value.code == error
    assert re.fullmatch(r"[0-9a-f]{32}", result.value.current["trace_id"])
    assert store.page_code("home") is None


def test_v6_frontend_revision_survives_package_migration(tmp_path):
    store = PageStore(tmp_path)
    with store.transaction() as db:
        db.execute("ALTER TABLE code_revision DROP COLUMN files")
        db.execute("ALTER TABLE code_revision DROP COLUMN server_digest")
        db.execute("PRAGMA user_version = 6")
        db.execute(
            "INSERT INTO code_revision(page_id,version,source,dependencies,digest,created_at) "
            "VALUES('home',1,'frontend only','{}','old-digest','then')"
        )
        db.execute("UPDATE page SET active_code_revision=1 WHERE id='home'")
    migrated = PageStore(tmp_path)
    assert migrated.page_code("home")["digest"] == "old-digest"
    assert migrated.read_page_file("home", "src/Page.tsx")["content"] == "frontend only"
    backup = tmp_path / "achilles.sqlite3.pre-page-packages-v6.backup"
    with sqlite3.connect(backup) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (6,)
        assert db.execute("SELECT source FROM code_revision").fetchone() == ("frontend only",)
    original = backup.read_bytes()
    PageStore(tmp_path)
    assert backup.read_bytes() == original


def test_route_proxy_requires_same_origin_page_bearer_and_active_revision(monkeypatch, tmp_path):
    root = tmp_path / "routes"
    monkeypatch.setenv("ACHILLES_HOME", str(root))
    store = PageStore(root)
    with store.transaction() as db:
        db.execute(
            "INSERT INTO page(id,route,title,created_at,updated_at) "
            "VALUES('other','/other','other','then','then')"
        )
        db.execute(
            """INSERT INTO code_revision(page_id,version,source,dependencies,files,created_at)
                      VALUES('home',3,'client','{}',?,'then')""",
            (json.dumps(package()),),
        )
        db.execute("UPDATE page SET active_code_revision=3 WHERE id='home'")
    app = homes.app(bind_host="127.0.0.1")
    calls = []

    async def invoke(page, export, request, *, trace_id, logs):
        calls.append((page, export, request, trace_id))
        logs("hello from the handler")
        return {"status": 200, "headers": {}, "body": {"hello": True}}

    monkeypatch.setattr(app.app.state.page_runtime, "invoke_admitted", invoke)
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 1234)) as client:
        payload = {"revision": 3, "request": {"method": "GET", "path": "/hello"}}
        home = {"authorization": f"Bearer {store.ensure_credential('home')}"}
        other = {"authorization": f"Bearer {store.ensure_credential('other')}"}

        def post(headers, body=payload):
            return client.post("/api/pages/home/route", headers=headers, json=body)

        origin = {"origin": "http://127.0.0.1"}
        for response, status, error in (
            (post(home), 403, "forbidden"),
            (post(origin), 401, "unauthorized"),
            (post(other | origin), 403, "forbidden"),
            (post(home | origin, payload | {"revision": 2}), 409, "stale_revision"),
        ):
            assert response.status_code == status
            assert response.json()["error"] == error
            assert re.fullmatch(r"[0-9a-f]{32}", response.json()["trace_id"])
        assert calls == []
        response = post(home | origin)
        assert response.status_code == 200
        assert response.json()["body"] == {"hello": True}
        assert "logs" not in response.json()
        assert calls == [
            (
                "home",
                "hello",
                {"method": "GET", "path": "/hello", "query": {}, "headers": {}, "body": None},
                response.json()["trace_id"],
            )
        ]
    # Only failed calls write a timeline row; the successful call wrote none.
    handler = [e for e in store.page_events("home")["events"] if e["kind"] == "handler"]
    assert [event["summary"] for event in handler] == ["stale_revision"]


def test_activation_closes_admission_and_waits_for_cancelled_child(tmp_path):
    from achilles.page_activation import ActivationError

    gate = PageStore(tmp_path).activation
    gate.grace = 0

    async def scenario():
        started, cancelled, release, finished, activated = [asyncio.Event() for _ in range(5)]
        proceed = threading.Event()
        loop = asyncio.get_running_loop()

        async def child():
            started.set()
            try:
                await asyncio.wait_for(asyncio.Future(), 10)
            finally:
                cancelled.set()
                await asyncio.wait_for(release.wait(), 10)
                finished.set()

        def activate():
            with gate.activate("home"):
                assert finished.is_set(), "activation entered before the child finished"
                loop.call_soon_threadsafe(activated.set)
                assert proceed.wait(10)

        async def peer():
            return "peer"

        running = asyncio.create_task(gate.run("home", child))
        activation = None
        try:
            await asyncio.wait_for(started.wait(), 10)
            activation = asyncio.create_task(asyncio.to_thread(activate))
            await asyncio.wait_for(cancelled.wait(), 10)
            assert not activated.is_set()
            with pytest.raises(ActivationError, match="activation_in_progress"):
                await gate.run("home", peer)
            assert await gate.run("other", peer) == "peer"
            release.set()
            with pytest.raises(ActivationError, match="activation_cancelled"):
                await asyncio.wait_for(running, 10)
            await asyncio.wait_for(activated.wait(), 10)
        finally:
            release.set()
            proceed.set()
            if activation is not None:
                await asyncio.wait_for(activation, 10)
            if not running.done():
                running.cancel()
                await asyncio.wait_for(asyncio.gather(running, return_exceptions=True), 10)
        assert await gate.run("home", peer) == "peer"

    asyncio.run(scenario())
