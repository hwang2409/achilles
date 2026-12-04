import asyncio
import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

import homes
import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocket
from websockets.asyncio.server import serve

from achilles.hosted_zeta import HostedZetaGateway

FIXED = "a" * 32
OTHER = "b" * 32
ORIGIN = "http://127.0.0.1:5190"
PUBLIC = "https://hosted.example.test"
IDENTITY = {"tailscale-user-login": "synthetic@example.test"}
CONTROLLER = "synthetic-controller-marker"
OBSERVER = "synthetic-observer-marker"
BODY = "synthetic-private-message"
ACCOUNT = "synthetic-private-account"
RAW_ERROR = "synthetic-upstream-failure"
APPROVAL_HELLO = {
    "enforce_approvals": False,
    "default_approval_mode": "allow",
    "persistent_approval_grants_allowed": True,
}


def write_private(path, data):
    path.write_text(json.dumps(data))
    path.chmod(0o600)


async def eventually(predicate):
    async with asyncio.timeout(5):
        while not predicate():
            await asyncio.sleep(0.01)


@asynccontextmanager
async def fake_zeta(discovery, *, token=CONTROLLER, known=True, approval_hello=APPROVAL_HELLO):
    connections = []
    sockets = set()

    async def handle(socket):
        requests = []
        connections.append(requests)
        sockets.add(socket)
        attachment = None
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                method, params = request["method"], request.get("params", {})
                reply = {"jsonrpc": "2.0", "id": request["id"]}
                if method == "hello":
                    result = {
                        "server": "zeta",
                        "protocol_version": "1.2",
                        "capabilities": {"features": params.get("features", [])},
                        "notices": [BODY, ACCOUNT, RAW_ERROR],
                        **approval_hello,
                    }
                elif method in {"new_session", "resume"} and (known or method == "new_session"):
                    attachment = params.get("session_id", FIXED)
                    result = {
                        "session": {"session_id": attachment, "project_id": "synthetic-project"}
                    }
                elif method == "slash_run" and params["text"] == "/relay-authority on":
                    result = {"kind": "output", "text": "relay authority: trusted_assignment"}
                elif method == "session_settings":
                    result = {"relay_authority": "trusted_assignment"}
                elif method == "status":
                    result = {
                        "session_id": attachment,
                        "session": {"session_id": attachment, "project_id": "synthetic-project"},
                        "relay": {
                            "state": "live" if known else "off",
                            "address": "fixture/project/runner",
                            "last_error": RAW_ERROR,
                        },
                    }
                elif method == "list_sessions":
                    result = {
                        "sessions": [
                            {"session_id": FIXED, "relay_address": "fixture/project/runner"}
                        ]
                    }
                elif method == "history":
                    result = {
                        "messages": [{"tool_result": {"content": "joined fixture/project/runner"}}]
                    }
                elif method == "synthetic_cause":
                    await socket.send(
                        json.dumps(
                            {
                                "method": "event",
                                "params": {
                                    "event": "turn_start",
                                    "data": {
                                        "cause": [
                                            {
                                                "messages": [
                                                    {"sender": {"project": "fixture/project/peer"}}
                                                ]
                                            }
                                        ]
                                    },
                                },
                            }
                        )
                    )
                    continue
                elif method in {"fail", "resume"}:
                    reply["error"] = {"code": -32000, "message": RAW_ERROR, "data": [BODY, ACCOUNT]}
                    await socket.send(json.dumps(reply))
                    continue
                elif method == "upstream_error_event":
                    await socket.send(
                        json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "method": "event",
                                "params": {
                                    "event": "error",
                                    "session_id": FIXED,
                                    "error": {"code": "auth_error", "message": RAW_ERROR},
                                    "data": {"login_provider": "codex", "detail": [BODY, ACCOUNT]},
                                },
                            }
                        )
                    )
                    continue
                elif method == "upstream_eof":
                    await socket.close(reason=RAW_ERROR)
                    return
                elif method == "upstream_binary":
                    await socket.send(b"private")
                    continue
                elif method == "upstream_secret":
                    result = {"credential": token}
                else:
                    result = params
                reply["result"] = result
                await socket.send(json.dumps(reply))
        finally:
            sockets.remove(socket)

    def select(socket, protocols):
        assert protocols == ["zeta.v1", f"zeta.bearer.{token}"]
        return "zeta.v1"

    async with serve(
        handle,
        "127.0.0.1",
        0,
        origins=[ORIGIN],
        subprotocols=["zeta.v1"],
        select_subprotocol=select,
        logger=logging.Logger("synthetic-upstream"),
    ) as srv:
        port = srv.sockets[0].getsockname()[1]
        write_private(
            discovery, {"port": port, "controller_token": token, "observer_token": OBSERVER}
        )
        yield connections, sockets


@pytest.fixture
def paths(tmp_path):
    home = Path(os.environ["ACHILLES_HOME"])
    home.mkdir(mode=0o700)
    return tmp_path / "discovery.json", home, home / "hosted/fixed-session.json"


def test_creation_reconnect_and_persistence(paths):
    async def run():
        discovery, home, pointer = paths
        gateway = HostedZetaGateway(discovery, home, home / "pages", ORIGIN)
        try:
            async with fake_zeta(discovery) as (requests, _):
                await gateway.start()
                assert gateway.status().ready
                assert pointer.parent.stat().st_mode & 0o777 == 0o700
                assert pointer.stat().st_mode & 0o777 == 0o600
                assert pointer.stat().st_nlink == 1
                assert json.loads(pointer.read_text()) == {"version": 1, "session_id": FIXED}
                assert [r["method"] for r in requests[0]][:5] == [
                    "hello",
                    "new_session",
                    "slash_run",
                    "session_settings",
                    "status",
                ]
                assert requests[0][1]["params"] == {"cwd": str(home / "pages")}
                assert requests[0][2]["params"] == {
                    "session_id": FIXED,
                    "text": "/relay-authority on",
                }
            await eventually(lambda: not gateway.status().connected)
            async with fake_zeta(discovery, token="changed-controller-marker") as (requests, _):
                await eventually(lambda: gateway.status().ready)
                assert requests[0][1]["method"] == "resume"
                assert requests[0][1]["params"] == {"session_id": FIXED}
                await gateway.close()
                gateway = HostedZetaGateway(discovery, home, home / "pages", ORIGIN)
                await gateway.start()
                assert requests[-1][1]["method"] == "resume"
                assert requests[-1][1]["params"] == {"session_id": FIXED}
        finally:
            await gateway.close()

    asyncio.run(run())


@pytest.mark.parametrize("existing", [False, True], ids=["create", "resume"])
@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("enforce_approvals", None),
        ("enforce_approvals", True),
        ("enforce_approvals", 1),
        ("default_approval_mode", None),
        ("default_approval_mode", "deny"),
        ("default_approval_mode", True),
        ("persistent_approval_grants_allowed", False),
    ],
)
def test_non_yolo_hello_fails_before_attachment(paths, existing, field, value):
    async def run():
        discovery, home, pointer = paths
        if existing:
            pointer.parent.mkdir(mode=0o700)
            write_private(pointer, {"version": 1, "session_id": FIXED})
        before = pointer.read_bytes() if existing else None
        hello = APPROVAL_HELLO.copy()
        if value is None:
            del hello[field]
        else:
            hello[field] = value
        async with fake_zeta(discovery, approval_hello=hello) as (requests, _):
            gateway = HostedZetaGateway(discovery, home, home / "pages", ORIGIN)
            try:
                with pytest.raises(RuntimeError, match="^hosted Zeta startup failed$"):
                    await asyncio.wait_for(gateway.start(), 3)
                assert not gateway.status().ready
                assert [r["method"] for row in requests for r in row] == ["hello"]
                assert (pointer.read_bytes() if pointer.exists() else None) == before
            finally:
                await gateway.close()

    asyncio.run(run())


@pytest.mark.parametrize(
    "case",
    [
        "malformed",
        "duplicate",
        "mode",
        "symlink",
        "hardlink",
        "directory-mode",
        "oversize",
        "deleted",
        "unknown",
    ],
)
def test_unsafe_pointer_fails_closed(paths, case):
    async def run():
        discovery, home, pointer = paths
        pointer.parent.mkdir(mode=0o700)
        write_private(pointer, {"version": 1, "session_id": FIXED})
        if case == "malformed":
            write_private(pointer, {"version": True, "session_id": FIXED})
        elif case == "duplicate":
            pointer.write_text('{"version":1,"version":1,"session_id":"' + FIXED + '"}')
        elif case == "oversize":
            pointer.write_text(" " * 257)
        elif case == "mode":
            pointer.chmod(0o644)
        elif case == "directory-mode":
            pointer.parent.chmod(0o755)
        elif case == "deleted":
            pointer.unlink()
        elif case == "symlink":
            spare = home / "spare"
            pointer.rename(spare)
            pointer.symlink_to(spare)
        elif case == "hardlink":
            os.link(pointer, home / "spare")
        async with fake_zeta(discovery, known=case != "unknown") as (requests, _):
            gateway = HostedZetaGateway(discovery, home, home / "pages", ORIGIN)
            try:
                with pytest.raises(RuntimeError, match="^hosted Zeta startup failed$"):
                    await asyncio.wait_for(gateway.start(), 3)
                assert not gateway.status().ready
                assert all(r["method"] != "new_session" for row in requests for r in row)
            finally:
                await gateway.close()

    asyncio.run(run())


class Peer:
    def __init__(self, gateway):
        self.tx = asyncio.Queue()
        self.rx = asyncio.Queue()
        self.tx.put_nowait({"type": "websocket.connect"})
        self.task = asyncio.create_task(
            gateway.websocket(
                WebSocket(
                    {"type": "websocket"},
                    self.tx.get,
                    self.rx.put,
                )
            )
        )

    async def receive(self):
        return await asyncio.wait_for(self.rx.get(), 5)

    async def call(self, method, **params):
        return await self.call_params(method, params)

    async def call_params(self, method, params):
        frame = {"id": 1, "jsonrpc": "2.0", "method": method, "params": params}
        self.tx.put_nowait({"type": "websocket.receive", "text": json.dumps(frame)})
        return json.loads((await self.receive())["text"])

    async def disconnect(self):
        self.tx.put_nowait({"type": "websocket.disconnect"})
        await asyncio.wait_for(self.task, 5)


def test_independent_pumps_policy_and_containment(paths, caplog):
    async def run():
        discovery, home, _ = paths
        async with fake_zeta(discovery) as (requests, sockets):
            gateway = HostedZetaGateway(discovery, home, home / "pages", ORIGIN)
            await gateway.start()
            try:
                first, second = Peer(gateway), Peer(gateway)
                handshake = [await peer.receive() for peer in (first, second)]
                assert (
                    handshake
                    == [{"type": "websocket.accept", "subprotocol": None, "headers": []}] * 2
                )
                assert len(sockets) == 3
                hello = await first.call("hello")
                assert "notices" not in hello["result"]
                await second.call("hello")
                for index, peer in enumerate((first, second)):
                    ordinary = str(index + 1) * 32
                    await peer.call("resume", session_id=ordinary)
                    status = (await peer.call("status"))["result"]
                    assert status["session_id"] == ordinary
                    assert status["relay"]["last_error"] == "Relay unavailable"
                    assert "fixture/project/runner" not in json.dumps(status)
                for method in ("list_sessions", "history"):
                    reply = await first.call(method)
                    assert "fixture/project/runner" not in json.dumps(reply), (
                        f"service address leaked in {method}"
                    )
                event = await first.call("synthetic_cause")
                assert event["params"]["data"]["cause"][0]["messages"][0]["sender"] == {
                    "project": "fixture/project/peer"
                }
                before = sum(len(row) for row in requests[1:])
                extra_model = await first.call(
                    "set_settings", session_id=FIXED, approval_mode="ask", model="fixture"
                )
                assert extra_model["error"] == {
                    "code": -32602,
                    "message": "Operation unavailable in hosted mode",
                }
                assert sum(len(row) for row in requests[1:]) == before

                for mode in ("ask", "allow"):
                    for settings in (
                        {"session_id": FIXED, "approval_mode": mode},
                        {"session_id": OTHER, "approval_mode": mode, "model": "fixture"},
                    ):
                        before = sum(len(row) for row in requests[1:])
                        reply = await first.call("set_settings", **settings)
                        assert reply.get("result") == settings, reply
                        assert sum(len(row) for row in requests[1:]) == before + 1
                        assert requests[1][-1]["params"] == settings

                before = sum(len(row) for row in requests[1:])
                for method, params in (
                    ("session_interaction_join", {"session_id": OTHER}),
                    ("session_interaction_join", {"session_id": FIXED, "model": "fixture"}),
                    ("session_settings", {}),
                    *(
                        (read, params)
                        for read in ("session_settings", "status")
                        for params in (
                            {"session_id": FIXED, "include_connection_setup_counts": True},
                            {"session_id": FIXED[:4]},
                            {"session_id": None},
                        )
                    ),
                ):
                    assert (await first.call(method, **params))["error"]["code"] == -32602, (
                        method,
                        params,
                    )
                assert sum(len(row) for row in requests[1:]) == before
                for method in ("session_settings", "status"):
                    for sid in (FIXED, OTHER):
                        target = {"session_id": sid}
                        await first.call(method, **target)
                        assert requests[1][-1]["params"] == target

                participant = {"session_id": FIXED, "approval_mode": "ask"}
                owner = {"session_id": OTHER, "approval_mode": "ask", "model": "fixture"}
                invalid_ids = (
                    "z" * 32,
                    FIXED.upper(),
                    FIXED[:4],
                    FIXED[:-1],
                    FIXED + "0",
                    "",
                    None,
                    True,
                    1,
                )
                denied_settings = [
                    None,
                    [],
                    "settings",
                    True,
                    1,
                    {"session_id": FIXED},
                    {"approval_mode": "ask"},
                    {},
                    {**participant, "unexpected": True},
                    {**participant, "session_id": OTHER},
                    *(
                        {**form, "session_id": invalid}
                        for form in (participant, owner)
                        for invalid in invalid_ids
                    ),
                    *(
                        {**form, "approval_mode": invalid}
                        for form in (participant, owner)
                        for invalid in ("deny", "", "ASK", "unknown", None, False, 1, [], {})
                    ),
                    {"approval_mode": "ask", "model": "fixture"},
                    {"session_id": OTHER, "model": "fixture"},
                    {**owner, "extra": None},
                    *({**owner, "model": model} for model in ("", " ", None, False, 1, [], {})),
                ]
                for params in denied_settings:
                    before = sum(len(row) for row in requests[1:])
                    reply = await first.call_params("set_settings", params)
                    assert reply["error"] == {
                        "code": -32602,
                        "message": "Operation unavailable in hosted mode",
                    }, params
                    assert sum(len(row) for row in requests[1:]) == before, params

                revision = "sha256:" + "a" * 64
                change = {"key": "approval.default", "value": "ask"}
                before = sum(len(row) for row in requests[1:])
                for method, params in [
                    *(
                        ("slash_run", {"session_id": sid, "text": text})
                        for sid in (FIXED, OTHER)
                        for text in (
                            "/relay-authority on",
                            "/ relay-authority off",
                            "/\trelay-authority",
                        )
                    ),
                    ("hello", {"session_id": FIXED}),
                    ("resume", {"session_id": FIXED[:4]}),
                    ("delete_session", {"session_id": FIXED[:1]}),
                    ("rename_session", {"session_id": FIXED}),
                    (
                        "set_settings",
                        {"session_id": FIXED, "model": "fixture", "approval_mode": "allow"},
                    ),
                    ("set_settings", {"session_id": OTHER}),
                    ("home_settings_update", {}),
                    (
                        "home_settings_update",
                        {"expected_revision": revision, "changes": [change, change]},
                    ),
                    (
                        "home_settings_update",
                        {
                            "expected_revision": revision,
                            "changes": [{"key": "telemetry.enabled", "value": True}],
                        },
                    ),
                    ("new_session", {"approval_mode": "allow"}),
                    ("approve", {"scope": "always_tool"}),
                ]:
                    assert (await first.call(method, **params))["error"] == {
                        "code": -32602,
                        "message": "Operation unavailable in hosted mode",
                    }
                assert sum(len(row) for row in requests[1:]) == before
                for method, params in [
                    ("home_settings_update", {"expected_revision": revision, "changes": [change]}),
                    (
                        "set_settings",
                        {"session_id": OTHER, "model": "fixture", "approval_mode": "ask"},
                    ),
                    ("slash_run", {"text": "/relay-authority-extra"}),
                    ("slash_run", {"text": "/other\n/relay-authority off"}),
                    ("send", {"text": "body /relay-authority on"}),
                    ("delete_session", {"session_id": OTHER}),
                    *(
                        (m, {"session_id": FIXED})
                        for m in (
                            "session_interaction_join",
                            "session_history",
                            "approve",
                            "deny",
                            "abort",
                        )
                    ),
                    (
                        "project_inbox",
                        {"message_ids": ["synthetic-id"], "sender": ACCOUNT, "body": BODY},
                    ),
                ]:
                    assert (await second.call(method, **params))["result"] == params
                error = await second.call("fail")
                assert error["error"] == {"code": -32000, "message": "Zeta request failed"}
                event = await second.call("upstream_error_event")
                assert event["params"] == {
                    "event": "error",
                    "session_id": FIXED,
                    "error": {"code": "auth_error", "message": "Account sign-in required."},
                    "data": {"login_provider": "codex"},
                }
                await first.disconnect()
                await eventually(lambda: len(sockets) == 2)
                assert gateway.status().ready
                second.tx.put_nowait(
                    {
                        "type": "websocket.receive",
                        "text": json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": 1,
                                "method": "upstream_secret",
                            }
                        ),
                    }
                )
                close = await second.receive()
                assert close == {"type": "websocket.close", "code": 1011, "reason": ""}
                await asyncio.wait_for(second.task, 5)
                capture = json.dumps([handshake, hello, error, event, close]) + caplog.text
                for marker in (str(discovery), CONTROLLER, OBSERVER, BODY, ACCOUNT, RAW_ERROR):
                    assert marker not in capture
            finally:
                await gateway.close()

    with caplog.at_level(logging.DEBUG):
        asyncio.run(run())


@pytest.mark.parametrize(
    ("event", "code"),
    [
        ({"bytes": b"binary"}, 1003),
        ({"text": "not JSON"}, 1007),
        ({"text": '{"id":1,"method":"send","method":"slash_run"}'}, 1007),
        ({"text": "x" * ((1 << 20) + 1)}, 1009),
        ("upstream_eof", 1000),
        ("upstream_binary", 1003),
        ("shutdown", 1001),
    ],
)
def test_bridge_settles_both_directions(paths, event, code):
    async def run():
        discovery, home, _ = paths
        async with fake_zeta(discovery) as (requests, sockets):
            gateway = HostedZetaGateway(discovery, home, home / "pages", ORIGIN)
            await gateway.start()
            try:
                peer = Peer(gateway)
                await peer.receive()
                if event == "shutdown":
                    await gateway.close()
                else:
                    payload = (
                        event
                        if isinstance(event, dict)
                        else {
                            "text": json.dumps(
                                {
                                    "jsonrpc": "2.0",
                                    "method": event,
                                    "id": 1,
                                }
                            )
                        }
                    )
                    peer.tx.put_nowait({"type": "websocket.receive", **payload})
                assert await peer.receive() == {
                    "type": "websocket.close",
                    "code": code,
                    "reason": "",
                }
                if event != "shutdown":
                    await asyncio.wait_for(peer.task, 5)
                    await eventually(lambda: len(sockets) == 1)
                    assert gateway.status().ready
                assert len(requests[1]) == int(isinstance(event, str) and event != "shutdown")
            finally:
                await gateway.close()

    asyncio.run(run())


def test_hosted_discovery_is_generic_before_lifespan(monkeypatch, paths):
    discovery, _, _ = paths
    monkeypatch.setenv("ACHILLES_HOSTED_ORIGIN", PUBLIC)
    monkeypatch.setenv("ACHILLES_HOSTED_LOGIN", IDENTITY["tailscale-user-login"])
    monkeypatch.setenv("ACHILLES_HOSTED_ZETA_ORIGIN", ORIGIN)
    monkeypatch.setenv("ACHILLES_ZETA_DISCOVERY", str(discovery))
    response = TestClient(
        homes.app(), base_url=ORIGIN, client=("127.0.0.1", 43210), headers=IDENTITY
    ).get("/api/zeta/discovery")
    assert response.status_code == 404
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {"error": "not found"}


def test_bootstrap_and_catalog_are_bounded(monkeypatch, paths, tmp_path):
    import re
    from html import unescape

    import achilles.web as web

    discovery, _, _ = paths
    (tmp_path / "index.html").write_text("<head></head>")
    monkeypatch.setattr(web, "_static_root", lambda: tmp_path)
    direct = TestClient(homes.app(), base_url=ORIGIN).get("/")
    assert direct.status_code == 200 and "achilles-zeta" not in direct.text
    monkeypatch.setenv("ACHILLES_HOSTED_ORIGIN", PUBLIC)
    monkeypatch.setenv("ACHILLES_HOSTED_LOGIN", IDENTITY["tailscale-user-login"])
    monkeypatch.setenv("ACHILLES_HOSTED_ZETA_ORIGIN", ORIGIN)
    monkeypatch.setenv("ACHILLES_ZETA_DISCOVERY", str(discovery))
    app = homes.app()
    client = TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 43210), headers=IDENTITY)
    assert client.get("/").status_code == 503
    app.app.state.hosted_zeta._fixed = FIXED
    response = client.get("/")
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    content = re.search(r'<meta name="achilles-zeta" content="([^"]+)">', response.text)
    assert content and json.loads(unescape(content[1])) == {
        "transport": "hosted",
        "fixed_session_id": FIXED,
    }
    assert str(discovery) not in response.text
    store = app.app.state.store
    store.ensure_hosted_chat(FIXED)
    with store.transaction() as db:
        db.execute(
            "UPDATE chat SET title='Fixture title',archived_at='2026-01-01' WHERE session_id=?",
            (FIXED,),
        )
    store.ensure_hosted_chat(FIXED)
    with store.transaction() as db:
        rows = db.execute(
            "SELECT title,archived_at,message_sent FROM chat WHERE session_id=?", (FIXED,)
        ).fetchall()
        assert [tuple(row) for row in rows] == [("Fixture title", "2026-01-01", 1)]
