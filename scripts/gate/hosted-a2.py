"""Headless hosted transport gate; only the relay and provider are synthetic."""

import asyncio
import io
import json
import logging
import os
import socket
import subprocess
from base64 import urlsafe_b64encode
from contextlib import AsyncExitStack, asynccontextmanager, redirect_stderr, redirect_stdout
from dataclasses import replace
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from tempfile import TemporaryFile
from unittest.mock import AsyncMock, patch

import httpx
import uvicorn
import zeta
from tests.support.fake_backend import FakeBackend, ScriptedTurn
from tests.support.fake_relay import ORIGIN, FakeRelay
from websockets.asyncio.client import connect
from zeta.accounts import AccountId
from zeta.accounts.usage import AccountUsage
from zeta.oauth import OAuthTokens
from zeta.project_registry import ProjectRegistry
from zeta.protocol.types import ErrorInfo, StreamEvent, StreamEventType, TextContent, ToolCall
from zeta.providers.completion import owned_completion
from zeta.providers.factory import credential_store
from zeta.relay.bridge import RelayBridge
from zeta.relay.client import RelayClient, exchange_enrollment
from zeta.relay.credential import save_credential
from zeta.server import ZetaServer

import achilles
from achilles.web import create_app

PUBLIC = "https://hosted.example.test"
LOGIN = "operator@example.test"
MESSAGE_ID = "1" * 32
BODY = "synthetic-private-relay-body"
ACCOUNT = "synthetic-private-account-path"
RAW = "synthetic-private-upstream-error"
FEATURES = ["multi_controller", "session_cwd", "delivery_id", "served_turn_end", "projects"]


class AuthFailureBackend(FakeBackend):
    model = "gpt-5.6-luna"

    @owned_completion
    async def complete(self, messages, tool_schemas):
        yield StreamEvent(StreamEventType.ERROR, error=ErrorInfo("auth_error", RAW, 401, True))


class Client:
    def __init__(self, wire, captured=None):
        self.wire = wire
        self.captured = captured
        self.events = []
        self.sequence = 0

    async def read(self):
        raw = await asyncio.wait_for(self.wire.recv(), 10)
        if self.captured is not None:
            self.captured.append(raw)
        return json.loads(raw)

    async def requests(self, *calls):
        ids = []
        for method, params in calls:
            self.sequence += 1
            ids.append(self.sequence)
            await self.wire.send(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": self.sequence,
                        "method": method,
                        "params": params,
                    }
                )
            )
        replies = {}
        while len(replies) != len(ids):
            frame = await self.read()
            if frame.get("id") in ids:
                replies[frame["id"]] = frame
            elif frame.get("method") == "event":
                self.events.append(frame["params"])
        return [replies[ident] for ident in ids]

    async def rpc(self, method, **params):
        [reply] = await self.requests((method, params))
        assert "result" in reply, f"real Zeta refused {method}"
        return reply["result"]

    async def event(self, name):
        while True:
            for index, event in enumerate(self.events):
                if event.get("event") == name:
                    return self.events.pop(index)
            frame = await self.read()
            if frame.get("method") == "event":
                self.events.append(frame["params"])


async def eventually(predicate):
    async with asyncio.timeout(12):
        while not predicate():
            await asyncio.sleep(0.02)


def bind(stack):
    listener = stack.enter_context(socket.socket())
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    return listener, f"127.0.0.1:{listener.getsockname()[1]}"


@asynccontextmanager
async def serve(app, listener, **kwargs):
    server = uvicorn.Server(uvicorn.Config(app, log_config=None, proxy_headers=False, **kwargs))
    task = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        await eventually(lambda: server.started or task.done())
        assert server.started, "Achilles refused startup"
        yield
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, 10)


@asynccontextmanager
async def achilles_app(*, browser=False):
    async with AsyncExitStack() as stack:
        listener, address = bind(stack)
        public = PUBLIC
        if browser:
            front, front_address = bind(stack)
            public = f"https://{front_address}"
        with patch.dict(os.environ, ACHILLES_HOSTED_ORIGIN=public):
            app = create_app(bind_host="127.0.0.1")
        await stack.enter_async_context(serve(app, listener, lifespan="on"))
        if browser:
            key, cert = (
                Path(os.environ["HOME"]) / name for name in ("test-key.pem", "test-cert.pem")
            )
            await asyncio.to_thread(
                subprocess.run,
                [
                    "openssl",
                    "req",
                    "-x509",
                    "-newkey",
                    "rsa:2048",
                    "-nodes",
                    "-days",
                    "1",
                    "-subj",
                    "/CN=127.0.0.1",
                    "-keyout",
                    str(key),
                    "-out",
                    str(cert),
                ],
                check=True,
                capture_output=True,
                timeout=10,
            )

            async def authenticated_proxy(scope, receive, send):
                # Synthetic Serve seam: replace incoming identity, preserve browser Origin.
                headers = [(k, v) for k, v in scope["headers"] if k != b"tailscale-user-login"]
                headers.append((b"tailscale-user-login", LOGIN.encode()))
                await app(dict(scope, headers=headers), receive, send)

            await stack.enter_async_context(
                serve(
                    authenticated_proxy, front, lifespan="off", ssl_keyfile=key, ssl_certfile=cert
                )
            )
        yield app.app.state.hosted_zeta, f"http://{address}", public


async def capture_browser(origin, fixed):
    limit = 16 * 1024 * 1024
    # Give Bun only the handle to an anonymous file, never a path to open.
    # Console stdout has corrupted captures over 1 MiB on CI.
    with TemporaryFile() as capture:
        process = await asyncio.create_subprocess_exec(
            "bun",
            "scripts/gate/hosted-a3.ts",
            origin,
            fixed,
            str(limit),
            stdin=capture,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
        )
        errors = bytearray()
        try:
            async with asyncio.timeout(70):
                while chunk := await process.stderr.read(4096):
                    errors.extend(chunk[: 4096 - len(errors)])
                await process.wait()
        finally:
            if process.returncode is None:
                process.kill()
                await process.communicate()
        if process.returncode:
            raise AssertionError(
                next(
                    (
                        line
                        for line in errors.decode(errors="replace").splitlines()
                        if line.startswith("error: hosted browser journey failed at ")
                    ),
                    "hosted browser gate failed",
                )
            )
        capture.seek(0)
        data = capture.read(limit + 1)
        assert 0 < len(data) <= limit, "missing or oversized hosted browser capture"
        try:
            frames = json.loads(data.decode("utf-8"))
        except (ValueError, RecursionError):
            raise AssertionError("invalid hosted browser capture JSON") from None
        assert isinstance(frames, list) and all(isinstance(frame, str) for frame in frames), (
            "invalid hosted browser capture shape"
        )
        assert "synthetic console capture" in frames, "missing normal browser capture"
        probe = "".join(map(chr, range(32))) + "\U0001f642" + "x" * (1024 * 1024) + "end"
        assert probe in frames, "large hosted browser capture changed in transit"
        return frames


async def scenario(captured, secrets):
    home, achilles_home = (Path(os.environ[key]) for key in ("ZETA_HOME", "ACHILLES_HOME"))
    cwd = achilles_home / "pages"
    achilles_home.mkdir(mode=0o700)
    cwd.mkdir(mode=0o700)
    pointer = achilles_home / "hosted/fixed-session.json"
    pointer.parent.mkdir(mode=0o700)
    discovery = Path(os.environ["HOME"]) / "discovery.json"
    os.environ.update(
        ACHILLES_HOSTED_ORIGIN=PUBLIC,
        ACHILLES_HOSTED_LOGIN=LOGIN,
        ACHILLES_HOSTED_ZETA_ORIGIN="http://127.0.0.1:5190",
        ACHILLES_ZETA_DISCOVERY=str(discovery),
        ZETA_TEST_SCRIPTED_PROVIDER="1",
    )

    def create_project():
        registry = ProjectRegistry(home / "projects")
        try:
            return registry.create_project("fixture", "synthetic", cwd)
        finally:
            registry._storage_lease.close()

    project = await asyncio.to_thread(create_project)
    relay = FakeRelay(
        lambda: (datetime.now(UTC) - datetime(2026, 1, 1, tzinfo=UTC)).total_seconds()
    )
    receiver = await exchange_enrollment(
        ORIGIN, "receiver", relay.issue_token(), transport=relay.transport
    )
    sender = await exchange_enrollment(
        ORIGIN, "sender", relay.issue_token(), transport=relay.transport
    )
    await asyncio.to_thread(save_credential, home, receiver)
    address = f"receiver/{project.project_id}/runner"
    secrets.extend((str(discovery), receiver.bearer, sender.bearer))
    backend = FakeBackend(
        [
            ScriptedTurn(
                tool_calls=[
                    ToolCall("synthetic-join", "relay", {"action": "join", "name": "runner"})
                ]
            ),
            ScriptedTurn(content=[TextContent("joined")]),
        ]
    )
    ordinary = FakeBackend(
        [
            ScriptedTurn(tool_calls=[ToolCall("synthetic-approval", "bash", {"command": "true"})]),
            ScriptedTurn(content=[TextContent("decision handled")]),
        ]
    )

    current = backend

    @asynccontextmanager
    async def start_zeta():
        server = await asyncio.to_thread(
            ZetaServer,
            home=home,
            cwd=cwd,
            port=0,
            ws_port=0,
            ws_discovery=discovery,
            ws_origins=(os.environ["ACHILLES_HOSTED_ZETA_ORIGIN"],),
            provider="codex",
            model="gpt-5.6-luna",
            cli_yolo=False,
            auto_memory=False,
            backend_factory=lambda *_: (current, "gpt-5.6-luna"),
        )
        try:
            # Like the supervisor's child boundary, discard the upstream startup banner.
            with redirect_stderr(io.StringIO()):
                await server.start()
            doc = json.loads(discovery.read_text())
            secrets.extend(
                (doc["controller_token"], doc["observer_token"], f"127.0.0.1:{doc['port']}")
            )
            server._account_warnings = (ACCOUNT,)
            yield server, doc
        finally:
            await server.close()

    async def hello(client):
        hello = await client.rpc("hello", protocol_version="1.2", features=FEATURES)
        assert set(FEATURES) <= set(hello["capabilities"]["features"])
        return hello

    def same_resident(server, fixed):
        record = server.controllers.resident(fixed)
        assert record is not None and server.controllers.owner_of(record) is not None
        assert record.runtime.loop.relay_authority == "trusted_assignment"
        assert record.runtime.loop.relay_status()["state"] == "live"
        assert json.loads(pointer.read_text()) == {"version": 1, "session_id": fixed}
        return record

    header = {"Tailscale-User-Login": LOGIN}

    def downstream(origin, public):
        return connect(
            origin.replace("http:", "ws:") + "/api/zeta/socket",
            origin=public,
            additional_headers=header,
            proxy=None,
        )

    with patch(
        "zeta.runtime.loop.relay.RelayBridge", partial(RelayBridge, transport=relay.transport)
    ):
        async with start_zeta() as (server, direct):
            # Test setup only: an upstream operator approves the real tool before ownership.
            url = f"ws://127.0.0.1:{direct['port']}"
            async with connect(
                url,
                origin=os.environ["ACHILLES_HOSTED_ZETA_ORIGIN"],
                proxy=None,
                subprotocols=["zeta.v1", f"zeta.bearer.{direct['controller_token']}"],
            ) as wire:
                client = Client(wire)
                await hello(client)
                fixed = (await client.rpc("new_session", cwd=str(cwd)))["session"]["session_id"]
                await client.rpc("send", session_id=fixed, text="join the synthetic relay")
                approval = await client.event("approval_request")
                assert approval["tool_call"]["name"] == "relay"
                await client.rpc("approve", request_id=approval["request_id"], scope="once")
                await client.event("turn_end")
                assert (await client.rpc("status"))["relay"]["state"] == "live"
            pointer.write_text(json.dumps({"version": 1, "session_id": fixed}))
            pointer.chmod(0o600)
            wake_start = len(backend.calls)
            backend.turns[wake_start:] = [ScriptedTurn(content=[TextContent("wake handled")])]
            async with achilles_app() as (gateway, _, _):
                await eventually(lambda: gateway.status().ready)
                same_resident(server, fixed)
                async with RelayClient(sender, transport=relay.transport) as client:
                    source = await client.join(project.project_id, "d" * 32, "peer")
                    await client.send(source, MESSAGE_ID, address, "info", "one delivery", BODY)
                    try:
                        await eventually(lambda: len(backend.calls) > wake_start)
                    except TimeoutError:
                        raise AssertionError("missing zero-tab relay wake turn") from None
                    await eventually(
                        lambda: same_resident(server, fixed).control.pair_state() == "idle"
                    )
                    original = relay._active_streams(address)[0]
                    relay.close_stream(address=address)
                    await eventually(
                        lambda: any(
                            stream is not original for stream in relay._active_streams(address)
                        )
                    )
                    assert len(backend.calls) == wake_start + 1
            async with achilles_app(browser=bool(os.environ.get("HOSTED_A3"))) as (
                gateway,
                origin,
                public,
            ):
                await eventually(lambda: gateway.status().ready)
                same_resident(server, fixed)
                assert len(backend.calls) == wake_start + 1
                # Keep Achilles running while Zeta rotates its websocket listener/credentials.
                await server.close()
                await eventually(lambda: not gateway.status().connected)
                async with start_zeta() as (restarted, _):
                    await eventually(lambda: gateway.status().ready)
                    resident = same_resident(restarted, fixed)
                    assert len(backend.calls) == wake_start + 1
                    async with httpx.AsyncClient(trust_env=False) as http:
                        assert (await http.get(origin + "/ready")).status_code == 403
                        assert (
                            await http.get(origin + "/ready", headers=header)
                        ).status_code == 204
                        refusal = await http.get(origin + "/api/zeta/discovery", headers=header)
                        assert (
                            refusal.status_code == 404
                            and refusal.headers["cache-control"] == "no-store"
                        )
                        assert refusal.json() == {"error": "not found"}
                        captured.append(refusal.text)
                    async with (
                        downstream(origin, public) as first,
                        downstream(origin, public) as second,
                    ):
                        assert first.subprotocol is second.subprotocol is None
                        a, b = Client(first, captured), Client(second, captured)
                        assert "notices" not in await hello(a)
                        await hello(b)
                        current = ordinary
                        one = (await a.rpc("new_session", cwd=str(cwd)))["session"]["session_id"]
                        two = (await b.rpc("new_session", cwd=str(cwd)))["session"]["session_id"]
                        assert len({one, two, fixed}) == 3
                        history = await b.rpc("session_history", session_id=fixed)

                        assert (
                            sum(
                                row.get("notification", {}).get("message_ids") == [MESSAGE_ID]
                                for row in history["messages"]
                            )
                            >= 1
                        ), "missing durable relay wake record"
                        assert (
                            sum(
                                row.get("event") == "served_turn_end" for row in history["messages"]
                            )
                            == 2
                        )
                        inbox = await b.rpc("project_inbox", project_id=project.project_id)
                        assert MESSAGE_ID in json.dumps(inbox) and source.address in json.dumps(
                            inbox
                        )
                        # Legitimate application content is not a diagnostic.
                        for sid, text in (
                            (fixed, "/relay-authority off"),
                            (one, "/\trelay-authority on"),
                        ):
                            [denied] = await a.requests(
                                ("slash_run", {"session_id": sid, "text": text})
                            )
                            assert denied["error"] == {
                                "code": -32602,
                                "message": "Operation unavailable in hosted mode",
                            }
                        [failure] = await a.requests((RAW, {}))
                        assert failure["error"]["message"] == "Zeta request failed"
                        params = {
                            "session_id": one,
                            "text": "ordinary synthetic delivery",
                            "delivery_id": "2" * 32,
                        }
                        await a.rpc("send", **params)
                        approval = await a.event("approval_request")
                        await a.rpc("send", **params)
                        answers = await a.requests(
                            *[("deny", {"request_id": approval["request_id"]})] * 2
                        )
                        assert sum("result" in reply for reply in answers) == 1
                        assert [
                            reply["error"]["code"] for reply in answers if "error" in reply
                        ] == [-32006]
                        await a.event("turn_end")
                        history = await a.rpc("session_history", session_id=one)
                        assert sum(row.get("role") == "user" for row in history["messages"]) == 1
                        await first.close()
                        assert (await b.rpc("status"))["session"]["session_id"] == two
                    assert same_resident(restarted, fixed) is resident
                    assert gateway.status().ready and len(backend.calls) == wake_start + 1
                    if os.environ.get("HOSTED_A3"):
                        backend.turns[len(backend.calls) :] = [
                            ScriptedTurn(
                                tool_calls=[
                                    ToolCall("browser-approve", "bash", {"command": "true"})
                                ]
                            ),
                            ScriptedTurn(content=[TextContent("approved synthetic turn")]),
                            ScriptedTurn(
                                tool_calls=[ToolCall("browser-deny", "bash", {"command": "true"})]
                            ),
                            ScriptedTurn(content=[TextContent("denied synthetic turn")]),
                            ScriptedTurn(delay=20),
                        ]
                        current = FakeBackend(
                            [
                                ScriptedTurn(content=[TextContent("ordinary synthetic reply")]),
                                ScriptedTurn(content=[TextContent("page synthetic reply")]),
                            ]
                        )
                        from achilles.pages import PageStore

                        store = PageStore(achilles_home)
                        with store.transaction() as db:
                            db.execute(
                                "INSERT INTO page(id,route,title,created_at,updated_at) "
                                "VALUES('synthetic-page','/synthetic-page','Synthetic page',"
                                "datetime('now'),datetime('now'))"
                            )
                        (cwd / "synthetic-page" / "workspace").mkdir(parents=True)

                        (home / "mcp.json").write_text(
                            json.dumps(
                                {
                                    "servers": {
                                        "achilles": {
                                            "transport": "streamable-http",
                                            "url": origin + "/mcp/",
                                            "headers": header,
                                        }
                                    }
                                }
                            )
                        )
                        from zeta.server import login as login_module

                        build_provider = login_module.build_login_provider
                        claim = {
                            "https://api.openai.com/auth": {
                                "chatgpt_account_id": "synthetic-account"
                            }
                        }
                        payload = urlsafe_b64encode(json.dumps(claim).encode()).decode().rstrip("=")
                        tokens = OAuthTokens(
                            f"e30.{payload}.synthetic", "synthetic-refresh", 4_000_000_000
                        )
                        secrets.extend((tokens.access_token, tokens.refresh_token))

                        def fake_provider(provider, home, account):
                            async def exchange(*_args):
                                nonlocal current
                                # The first account becomes the default for the recovery chat.
                                failed = credential_store(
                                    "codex", home=home, account=AccountId("codex", "failed")
                                )
                                await asyncio.to_thread(failed.save, tokens)
                                current = AuthFailureBackend([])
                                return tokens

                            return replace(
                                build_provider(provider, home, account),
                                callback_port=0,
                                build_authorization_url=lambda state, _challenge, redirect: str(
                                    httpx.URL(
                                        "https://signin.invalid/",
                                        params={"redirect": redirect, "state": state},
                                    )
                                ),
                                exchange_authorization_code=exchange,
                            )

                        with (
                            patch.object(login_module, "build_login_provider", fake_provider),
                            patch.object(AccountUsage, "refresh_stale", AsyncMock(return_value={})),
                        ):
                            captured.extend(await capture_browser(public, fixed))
                        assert gateway.fixed_session_id == fixed
                        same_resident(restarted, fixed)
                        backend.turns[len(backend.calls) :] = [
                            ScriptedTurn(
                                tool_calls=[ToolCall("fixture-race", "bash", {"command": "true"})]
                            ),
                            ScriptedTurn(content=[TextContent("synthetic decision recorded")]),
                        ]
                        async with (
                            downstream(origin, public) as first,
                            downstream(origin, public) as second,
                        ):
                            left, right = Client(first, captured), Client(second, captured)
                            for peer in (left, right):
                                await peer.rpc(
                                    "hello",
                                    protocol_version="1.2",
                                    features=[
                                        *FEATURES,
                                        "session_replay_seq",
                                        "shared_session_interaction",
                                    ],
                                )
                                joined = await peer.rpc(
                                    "session_interaction_join", session_id=fixed
                                )
                                assert joined["interaction"] == {
                                    "session_id": fixed,
                                    "role": "participant",
                                }
                            await left.rpc(
                                "send", session_id=fixed, text="synthetic competing decisions"
                            )
                            approval = await right.event("approval_request")
                            params = {"request_id": approval["request_id"], "session_id": fixed}
                            answers = await asyncio.gather(
                                left.requests(("approve", {**params, "scope": "once"})),
                                right.requests(("deny", params)),
                            )
                            assert sum("result" in reply for [reply] in answers) == 1
                            assert [
                                reply["error"]["code"] for [reply] in answers if "error" in reply
                            ] == [-32006]
                            await first.close()
                            await right.event("turn_end")
                            assert same_resident(restarted, fixed) is resident
    captured.append(json.dumps({"open_sessions": [fixed, one, two]}))


def main():
    assert Path(achilles.__file__).resolve().is_relative_to(Path.cwd() / "src")
    assert (
        Path(zeta.__file__).resolve().is_relative_to(Path(os.environ["HOSTED_A2_ZETA"]).resolve())
    )
    captured, secrets = [], [BODY, ACCOUNT, RAW, "zeta.bearer."]
    stdout, stderr, logs = io.StringIO(), io.StringIO(), io.StringIO()
    handler = logging.StreamHandler(logs)
    # The production supervisor discards upstream child output. Capture Achilles, not
    # the fixture's in-process Zeta logger (which logs its own listener addresses).
    handler.addFilter(lambda record: not record.name.startswith("zeta"))
    logging.getLogger().addHandler(handler)
    try:
        with redirect_stdout(stdout), redirect_stderr(stderr):
            asyncio.run(asyncio.wait_for(scenario(captured, secrets), 120))
    finally:
        logging.getLogger().removeHandler(handler)
    diagnostics = stdout.getvalue() + stderr.getvalue() + logs.getvalue()
    assert not any(secret in diagnostics for secret in secrets), "sensitive value in diagnostics"
    assert not any(secret in frame for secret in secrets[1:] for frame in captured), (
        "sensitive value in downstream capture"
    )
    if os.environ.get("HOSTED_A3"):
        print(
            "hosted a3a: headless participant, approval, stop, "
            "ordinary and page chats, account read/login/switch, reload and containment passed"
        )
    print(
        "hosted a2: pinned imports, wake/restarts, independent transports, "
        "approval/delivery and containment passed"
    )


if __name__ == "__main__":
    main()
