import hashlib
import json
import secrets
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier, Event

import pytest
from homes import app
from starlette.testclient import TestClient
from test_web import _mcp

from achilles.page_package import validate_files
from achilles.page_secrets import SecretRedactor
from achilles.pages import PageStore
from achilles.validation import ValidationError

HOOK = {"job": "work", "delivery_id_header": "X-Delivery-ID"}
CONTROL = "/api/pages/home/webhooks/incoming/"


def package(hooks):
    return {
        "page.json": json.dumps(
            {
                "format_version": 1,
                "client": "src/main.ts",
                "server": "server/main.ts",
                "jobs": [{"name": "work", "export": "work"}, {"name": "other", "export": "other"}],
                "webhooks": hooks,
            }
        ),
        "package.json": '{"dependencies":{}}',
        "src/main.ts": "/* synthetic */",
        "server/main.ts": "export const work = () => null; export const other = () => null;",
    }


@pytest.fixture
def hook_app(monkeypatch):
    monkeypatch.setattr(
        "achilles.pages.build_page",
        lambda *a, **k: dict(
            digest="synthetic", size=1, dependencies={}, resolved_dependencies={}, lockfile=""
        ),
    )
    application = app(bind_host="127.0.0.1")
    store = application.app.state.store
    store.set_create_mode("home", True)
    store.write_page("home", files=package({"incoming": HOOK, "plain": {"job": "other"}}))
    return application, store


def local(application):
    return TestClient(application, client=("127.0.0.1", 1234), base_url="http://127.0.0.1")


def issue(client, application):
    response = client.post(CONTROL + "rotate", headers=shell(application))
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    return response.json()


def shell(application):
    return {"X-Achilles-Shell": application.app.state.shell_token}


def auth(hook, delivery="synthetic-delivery"):
    return {"Authorization": "Bearer " + hook["bearer"], "X-Delivery-ID": delivery}


def query(store, statement):
    with closing(store._connect()) as db:
        return [tuple(row) for row in db.execute(statement)]


@pytest.mark.parametrize(
    "declaration",
    [
        [HOOK],
        {"bad/hook": HOOK},
        {"incoming": {"job": "missing"}},
        {"incoming": HOOK | {"bearer": "outside-input"}},
        {"incoming": HOOK | {"delivery_id_header": "AUTHORIZATION"}},
        {"incoming": HOOK | {"delivery_id_header": "has whitespace"}},
    ],
)
def test_webhook_manifest_rejects_invalid_declarations(declaration):
    with pytest.raises(ValidationError) as invalid:
        validate_files(package(declaration))
    assert invalid.value.path.startswith("/files/page.json/webhooks")


def test_ingress_authentication_and_bounds(hook_app, monkeypatch):
    application, store = hook_app
    seen = []
    compare = secrets.compare_digest

    def observe(left, right):
        seen.append((len(left), len(right)))
        return compare(left, right)

    with local(application) as client:
        hook = issue(client, application)
        path = hook["path"]
        assert path.startswith("/api/hooks/") and len(path.rsplit("/", 1)[1]) == 32
        monkeypatch.setattr("achilles.page_webhooks.secrets.compare_digest", observe)
        for target, headers in (
            (path, {}),
            (path, {"Authorization": "Bearer wrong"}),
            ("/api/hooks/" + "0" * 32, auth(hook)),
            ("/api/hooks/home/incoming", auth(hook)),
            (path + "/", auth(hook)),
            (path, [("authorization", auth(hook)["Authorization"])] * 2),
        ):
            response = client.post(target, headers=headers, content=b"not read")
            assert (response.status_code, response.json()) == (
                401,
                {"error": "webhook_unauthorized"},
            )
        assert seen == [(32, 32)] * 6
        for method in ("GET", "PUT", "OPTIONS", "TRACE", "DELETE"):
            response = client.request(method, path, headers=auth(hook))
            assert response.status_code == 405
            assert response.headers["allow"] == "POST"
        for body in (b"[", b"NaN", b"1e999", b'"\\ud800"', b"\xff", b"[" * 2000):
            response = client.post(path, headers=auth(hook), content=body)
            assert (response.status_code, response.json()) == (
                400,
                {"error": "invalid_webhook_body"},
            )
        response = client.post(path, headers=auth(hook), content=iter([b" " * 65536] * 17))
        assert (response.status_code, response.json()) == (413, {"error": "request_too_large"})
        response = client.post(
            path, json={}, headers={"Authorization": auth(hook)["Authorization"]}
        )
        assert (response.status_code, response.json()) == (400, {"error": "invalid_delivery_id"})
        for value in ("one,two", "a" * 257):
            response = client.post(path, headers=auth(hook, value), json={})
            assert response.json() == {"error": "invalid_delivery_id"}
        assert query(store, "SELECT id FROM page_job") == []
        assert query(store, "SELECT summary FROM page_event WHERE kind='webhook'") == [
            ("incoming: credential rotated",)
        ]


def test_concurrent_retries_and_atomic_receipt(hook_app):
    application, store = hook_app
    with local(application) as client:
        hook = issue(client, application)
        path = hook["path"]
        with store.transaction() as db:
            db.execute(
                "CREATE TRIGGER reject_receipt BEFORE INSERT ON page_webhook_delivery "
                "BEGIN SELECT RAISE(ABORT, 'private error'); END"
            )
        failed = client.post(path, headers=auth(hook), json={"value": "discard"})
        assert (failed.status_code, failed.json()) == (503, {"error": "webhook_unavailable"})
        assert query(store, "SELECT id FROM page_job") == []
        assert (
            query(store, "SELECT summary FROM page_event WHERE state='ok' AND kind='webhook'") == []
        )
        with store.transaction() as db:
            db.execute("DROP TRIGGER reject_receipt")
        barrier = Barrier(2)

        def deliver(value):
            barrier.wait(timeout=5)
            return client.post(path, headers=auth(hook), json={"value": value})

        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(deliver, ("first", "second")))
        assert [r.status_code for r in replies] == [202, 202]
        assert replies[0].json() == replies[1].json()
        receipt = replies[0].json()["receipt_id"]
        assert query(store, "SELECT id,name FROM page_job") == [(receipt, "work")]
        assert query(store, "SELECT d.delivery_hash,d.receipt_id FROM page_webhook_delivery d") == [
            (hashlib.sha256(b"synthetic-delivery").digest(), receipt)
        ]
    with local(app(bind_host="127.0.0.1")) as restarted:
        response = restarted.post(path, headers=auth(hook), json={"value": "retry after restart"})
        assert response.status_code == 202 and response.json() == {"receipt_id": receipt}
    assert query(store, "SELECT id,name FROM page_job") == [(receipt, "work")]


def test_dedupe_window_keeps_only_the_newest_delivery_ids(hook_app, monkeypatch):
    application, store = hook_app
    monkeypatch.setattr("achilles.page_webhooks.DELIVERY_IDS_KEPT", 2)
    with local(application) as client:
        hook = issue(client, application)

        def send(delivery):
            response = client.post(hook["path"], headers=auth(hook, delivery), json={})
            assert response.status_code == 202
            return response.json()["receipt_id"]

        first, second, third = send("one"), send("two"), send("three")
        assert query(store, "SELECT receipt_id FROM page_webhook_delivery ORDER BY rowid") == [
            (second,),
            (third,),
        ]
        assert send("three") == third
        assert send("one") not in {first, second, third}
        # Webhook timeline rows stream to the page like any other event.
        bearer = {"Authorization": "Bearer " + store.ensure_credential("home")}
        streamed, cursor = [], None
        while not any(e["kind"] == "webhook" and e["state"] == "ok" for e in streamed):
            reply = client.get(
                "/api/pages/home/events/live",
                params={"revision": 1},
                headers=bearer | ({"x-achilles-event-cursor": cursor} if cursor else {}),
            ).json()
            assert reply["events"], "webhook event never streamed"
            streamed, cursor = streamed + reply["events"], reply["cursor"]
        assert "incoming: delivery queued" in [e["summary"] for e in streamed]
    assert len(query(store, "SELECT id FROM page_job")) == 4


def test_webhook_tables_migrate_from_v11_after_a_backup(hook_app):
    _, store = hook_app
    with store.transaction() as db:
        db.execute("DROP TABLE page_webhook_delivery")
        db.execute("DROP TABLE page_webhook")
        db.execute("PRAGMA user_version = 11")
    backup = store.root / "achilles.sqlite3.pre-page-webhooks-v11.backup"
    assert not backup.exists()
    migrated = PageStore(store.root)
    with closing(sqlite3.connect(backup)) as db:
        assert db.execute("PRAGMA user_version").fetchone() == (11,)
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='page_webhook'").fetchone()
    assert query(migrated, "PRAGMA user_version") == [(12,)]
    assert query(migrated, "SELECT name FROM page_webhook ORDER BY name") == []
    original = backup.read_bytes()
    PageStore(store.root)
    assert backup.read_bytes() == original


def test_hook_bearer_has_no_other_authority_and_is_not_echoed(hook_app, caplog):
    application, store = hook_app
    with local(application) as client:
        page_auth = {"Authorization": "Bearer " + store.ensure_credential("home")}
        assert client.post(CONTROL + "rotate", headers=page_auth).status_code == 403
        assert (
            client.post(
                CONTROL + "rotate", headers=shell(application) | {"Origin": "null"}
            ).status_code
            == 403
        )
        hook = issue(client, application)
        path, bearer = hook["path"], hook["bearer"]
        for uri in (
            "/",
            "/api/pages",
            "/api/pages/home",
            "/api/pages/home/credential",
            "/api/pages/home/events",
            "/api/zeta/discovery",
            "/mcp/",
            "/api/pages/home/route",
        ):
            assert client.get(uri, headers=auth(hook)).status_code == 403
        assert client.post(CONTROL + "rotate", headers=auth(hook)).status_code == 403
        assert client.post(path, headers=page_auth, json={}).status_code == 401
        escaped = ('{"key":"\\u0061' + bearer[1:] + '"}').encode()
        assert client.post(path, headers=auth(hook), content=escaped).json() == {
            "error": "invalid_webhook_body"
        }
        assert client.post(path, headers=auth(hook, bearer), json={}).json() == {
            "error": "invalid_delivery_id"
        }
        response = client.post(
            path,
            headers=auth(hook)
            | {
                "Cookie": bearer,
                "X-Raw": bearer,
                "content-type": "application/json; private=" + bearer,
            },
            json={"ok": True},
        )
        assert response.status_code == 202 and bearer not in response.text
        (row,) = query(store, "SELECT input FROM page_job")
        assert json.loads(row[0]) == {
            "body": {"ok": True},
            "headers": {"content-type": "application/json"},
        }
        assert query(store, "SELECT token_hash FROM page_webhook WHERE name='incoming'") == [
            (hashlib.sha256(bearer.encode()).digest(),)
        ]
        health = client.get("/api/pages/home/events", headers=shell(application))
        assert health.status_code == 200
        assert bearer not in health.text and "token_hash" not in health.text
        (event,) = [
            e for e in health.json()["events"] if e["kind"] == "webhook" and e["state"] == "ok"
        ]
        assert event["trace_id"] == health.json()["jobs"][0]["trace_id"]
        rpc = _mcp(client, store.ensure_credential("home"))
        inspect = rpc("tools/call", {"name": "inspect_page", "arguments": {"events": True}})
        assert bearer not in json.dumps(inspect) and "token_hash" not in json.dumps(inspect)
        assert "last_receipt_id" in json.dumps(inspect)
        assert bearer not in client.get("/api/pages/home").text
        assert bearer not in store.read_page_file("home", "page.json")["content"]
        assert bearer not in caplog.text
    with local(app(bind_host="0.0.0.0")) as disabled:
        assert disabled.post(path, headers=auth(hook), json={}).status_code == 404


def test_rotation_revoke_and_revision_are_scoped(hook_app):
    application, store = hook_app
    with local(application) as client:
        original = issue(client, application)
        path = original["path"]
        store.write_page("home", files=package({"incoming": HOOK}))
        accepted = client.post(path, headers=auth(original), json={})
        assert accepted.status_code == 202
        rotated = issue(client, application)
        assert rotated["path"] == path and rotated["bearer"] != original["bearer"]
        assert client.post(path, headers=auth(original), json={}).status_code == 401
        assert client.post(path, headers=auth(rotated), json={}).json() == accepted.json()
        rpc = _mcp(client, store.ensure_credential("home"))

        def configure(action):
            result = rpc(
                "tools/call",
                {
                    "name": "configure_page_webhook",
                    "arguments": {"name": "incoming", "action": action},
                },
            )
            assert not result.get("isError")
            return json.loads(result["content"][0]["text"])

        assert "bearer" not in configure("revoke")
        assert client.post(path, headers=auth(rotated), json={}).status_code == 401
        mcp_issued = configure("rotate")
        assert mcp_issued["path"] == path and mcp_issued["bearer"] != rotated["bearer"]
        store.write_page("home", files=package({"incoming": {"job": "other"}}))
        assert client.post(path, headers=auth(mcp_issued), json={}).status_code == 401
        changed = issue(client, application)
        assert changed["path"] != path and changed["job"] == "other"
        assert client.post(changed["path"], headers=auth(changed), json={}).status_code == 202
        assert client.post(changed["path"], headers=auth(changed), json={}).status_code == 202
    assert query(store, "SELECT name,count(*) FROM page_job GROUP BY name ORDER BY name") == [
        ("other", 2),
        ("work", 1),
    ]


@pytest.mark.parametrize(("prefix", "expected_job"), [("01", "[redacted]"), ("ed", "")])
def test_short_secret_redacts_page_fields_but_not_the_hook_path(
    hook_app, monkeypatch, prefix, expected_job
):
    application, store = hook_app
    # A secret that matches the marker must blank the field instead.
    public_id = prefix * 16
    with store.transaction() as db:
        db.execute("UPDATE page_webhook SET public_id=? WHERE name='incoming'", (public_id,))
    short = SecretRedactor([prefix, "work"])
    monkeypatch.setattr(store.secrets, "redactor", lambda *_args: short)
    with local(application) as client:
        shown = issue(client, application)
    assert shown["path"] == f"/api/hooks/{public_id}"
    assert shown["name"] == "incoming" and shown["job"] == expected_job


def test_revocation_wins_against_a_request_already_reading_its_body(hook_app, monkeypatch):
    application, store = hook_app
    authenticated, resume = Event(), Event()
    authenticate = application.webhooks.authenticate

    def pause_after_auth(*args):
        authenticate(*args)
        authenticated.set()
        assert resume.wait(timeout=5)

    with local(application) as client, ThreadPoolExecutor(max_workers=1) as sender:
        hook = issue(client, application)
        monkeypatch.setattr(application.webhooks, "authenticate", pause_after_auth)
        pending = sender.submit(client.post, hook["path"], headers=auth(hook), json={})
        try:
            assert authenticated.wait(timeout=5)
            assert client.post(CONTROL + "revoke", headers=shell(application)).status_code == 200
        finally:
            resume.set()
        rejected = pending.result(timeout=5)
        assert (rejected.status_code, rejected.json()) == (401, {"error": "webhook_unauthorized"})
    assert query(store, "SELECT id FROM page_job") == []


@pytest.mark.parametrize(
    ("change", "path", "shape"),
    [
        # The three wrong shapes the wave-2 proof agent guessed first.
        ({"webhooks": [{"name": "incoming", "job": "work"}]}, "/webhooks", '{"<name>":{"job"'),
        ({"jobs": [{"name": "work", "handler": "work"}]}, "/jobs/0", '"max_attempts"?:1-10'),
        ({"routes": [{"name": "r", "method": "GET", "path": "/r"}]}, "/routes/0", '"export"}'),
    ],
)
def test_manifest_diagnostics_name_the_field_and_show_the_shape(change, path, shape):
    files = package({})
    files["page.json"] = json.dumps(json.loads(files["page.json"]) | change)
    with pytest.raises(ValidationError) as invalid:
        validate_files(files)
    assert invalid.value.path == "/files/page.json" + path
    assert shape in invalid.value.expected


def test_write_page_example_manifest_is_valid():
    from achilles.mcp_server import PAGE_JSON_EXAMPLE

    files = {
        "page.json": json.dumps(PAGE_JSON_EXAMPLE),
        "package.json": '{"dependencies":{}}',
        "src/main.tsx": "/* synthetic */",
        "server/index.ts": "/* synthetic */",
        "migrations/0001_init.sql": "CREATE TABLE note (body TEXT);",
    }
    validate_files(files)


def test_test_delivery_uses_the_ingress_path_without_the_bearer(hook_app):
    application, store = hook_app
    peer, *_ = store.create_page("/peer", "Peer", None, "home", [])
    with local(application) as client:
        rpc = _mcp(client, store.ensure_credential("home"))

        def send(name="incoming", **arguments):
            result = rpc(
                "tools/call",
                {
                    "name": "configure_page_webhook",
                    "arguments": {"name": name, "action": "test", **arguments},
                },
            )
            return result.get("isError", False), json.loads(result["content"][0]["text"])

        assert send(body={}, delivery_id="d1") == (True, {"error": "webhook_disabled"})
        bearer = issue(client, application)["bearer"]
        failed, sent = send(body={"note": "synthetic"}, delivery_id="d1")
        assert not failed and set(sent) == {"receipt_id", "job_id"}
        assert sent["receipt_id"] == sent["job_id"] and bearer not in json.dumps(sent)
        assert send(body={"note": "again"}, delivery_id="d1") == (False, sent)
        assert send(body={}) == (True, {"error": "invalid_delivery_id"})
        assert send(body={"key": bearer}, delivery_id="d2") == (
            True,
            {"error": "invalid_webhook_body"},
        )
        assert send("missing", body={}) == (True, {"error": "webhook_not_found"})
        peer_rpc = _mcp(client, store.ensure_credential(peer["id"]))
        other = peer_rpc(
            "tools/call",
            {
                "name": "configure_page_webhook",
                "arguments": {"name": "incoming", "action": "test", "body": {}},
            },
        )
        assert json.loads(other["content"][0]["text"]) == {"error": "webhook_not_found"}
    assert query(store, "SELECT id,name,input FROM page_job") == [
        (
            sent["job_id"],
            "work",
            json.dumps(
                {"body": {"note": "synthetic"}, "headers": {"content-type": "application/json"}},
                separators=(",", ":"),
                sort_keys=True,
            ),
        )
    ]
