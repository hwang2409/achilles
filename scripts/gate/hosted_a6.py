"""Headless hosted transport gate; only the relay and provider are synthetic."""

import asyncio
import io
import json
import logging
import os
import re
import shlex
import signal
import socket
import stat
import subprocess
import sys
import tomllib
from contextlib import AsyncExitStack, asynccontextmanager, redirect_stderr, redirect_stdout
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryFile
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import uvicorn
import zeta
from starlette.applications import Starlette
from starlette.responses import Response, StreamingResponse
from starlette.routing import Route, WebSocketRoute
from tests.support.fake_backend import FakeBackend, ScriptedTurn
from tests.support.fake_relay import ORIGIN, FakeRelay
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus
from zeta.core.approval import ApprovalDecision, ApprovalPolicy
from zeta.core.session import SessionManager
from zeta.project_registry import ProjectRegistry
from zeta.protocol.types import TextContent, ToolCall
from zeta.relay.bridge import RelayBridge
from zeta.relay.client import RelayClient, exchange_enrollment
from zeta.relay.credential import save_credential
from zeta.server import ZetaServer
from zeta.server.handlers.history import history as session_history
from zeta.skills import SkillCatalog
from zeta.tools.registry import ToolRegistry
from zeta.tools.relay import register_relay

import achilles

LOGIN = "operator@example.test"
BODY = "synthetic-private-relay-body"
ACCOUNT = "synthetic-private-account-path"
RAW = "synthetic-private-upstream-error"
FEATURES = ["multi_controller", "session_cwd", "delivery_id", "served_turn_end", "projects"]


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


async def capture_browser(origin, fixed):
    limit = 16 * 1024 * 1024
    # Give Bun only the handle to an anonymous file, never a path to open.
    # Console stdout has corrupted captures over 1 MiB on CI.
    with TemporaryFile() as capture:
        process = await asyncio.create_subprocess_exec(
            "bun",
            "scripts/gate/hosted-browser.ts",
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


HEADER = {"Tailscale-User-Login": LOGIN}
MODEL = "gpt-5.6-luna"
INTERACTION = [*FEATURES, "session_replay_seq", "shared_session_interaction"]


def downstream(origin, public):
    return connect(
        origin.replace("http:", "ws:") + "/api/zeta/socket",
        origin=public,
        additional_headers=HEADER,
        proxy=None,
    )


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class HostedFixture:
    def __init__(self, temp, app_port, public, relay):
        self.repo = Path.cwd()
        self.data = temp / "data"
        self.release = temp / "release"
        self.data.mkdir(mode=0o700)
        self.release.mkdir()
        self.home = self.data / "zeta"
        self.achilles = self.data / "achilles"
        self.pages = self.achilles / "pages"
        self.ports = [app_port, free_port(), free_port()]
        assert len(set(self.ports)) == 3
        self.origin = f"http://127.0.0.1:{app_port}"
        self.public = public
        self.discovery = self.data / "run/zeta-ws.json"
        self.pointer = self.achilles / "hosted/fixed-session.json"
        app_bin = self.release / ".venv/bin"
        app_bin.mkdir(parents=True)
        app_python = app_bin / "python"
        app_python.write_text(
            f'#!/bin/sh\nexec {shlex.quote(str(self.repo / ".venv/bin/python"))} "$@"\n'
        )
        app_python.chmod(0o700)
        docker_config = temp / "docker"
        docker_config.mkdir(mode=0o700)
        self.docker_env = {
            "PATH": os.environ["PATH"],
            "HOME": str(temp),
            "DOCKER_CONFIG": str(docker_config),
            "DOCKER_HOST": os.environ["HOSTED_GATE_DOCKER_HOST"],
        }
        docker_vars = {k: v for k, v in self.docker_env.items() if k.startswith("DOCKER_")}
        (app_bin / "achilles").write_text(
            "import os\n"
            f"os.environ.update({docker_vars!r})\n"
            "from pathlib import Path\n"
            "import achilles\n"
            f"assert Path(achilles.__file__).resolve().is_relative_to({str(self.repo / 'src')!r})\n"
            "from achilles.cli import main\n"
            "raise SystemExit(main())\n"
        )
        for dirname in ("scripts", "config"):
            (self.release / dirname).mkdir()
        for name in ("hosted", "hostedPolicy", "zetaEnv", "processOwnership"):
            copyfile(self.repo / f"scripts/{name}.ts", self.release / f"scripts/{name}.ts")
        copyfile(
            self.repo / "config/hosted-settings.toml", self.release / "config/hosted-settings.toml"
        )
        scripts = self.release / ".cache/zeta/.venv/bin"
        scripts.mkdir(parents=True)
        interpreter = scripts / "python"
        interpreter.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} "$@"\n')
        interpreter.chmod(0o700)
        zeta_root = str(Path(os.environ["HOSTED_ZETA_CHECKOUT"]).resolve())
        (scripts / "zeta").write_text(
            "import os, sys\n"
            f"os.environ['SSL_CERT_FILE'] = {str(temp / 'test-cert.pem')!r}\n"
            f"sys.path[:0] = {[str(self.repo / 'scripts/gate'), zeta_root, zeta_root + '/src']!r}\n"
            "from hosted_zeta_fixture import run\n"
            f"raise SystemExit(run({zeta_root!r}, {relay!r}))\n"
        )
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(temp),
            "ACHILLES_HOSTED_DATA": str(self.data),
            "ACHILLES_HOSTED_ORIGIN": public,
            "ACHILLES_HOSTED_LOGIN": LOGIN,
            "ACHILLES_HOSTED_PROVIDER": "codex",
            "ACHILLES_HOSTED_MODEL": MODEL,
            **{
                f"ACHILLES_HOSTED_{key}_PORT": str(port)
                for key, port in zip(("APP", "ZETA", "ZETA_WS"), self.ports, strict=True)
            },
        }
        self.command = ["bun", "--no-env-file", str(self.release / "scripts/hosted.ts")]

    def turns(self, *turns):
        path = self.home / "fixture-turns.json"
        temporary = path.with_suffix(".next")
        temporary.write_text(json.dumps(turns))
        temporary.replace(path)

    async def check_make_stop_isolation(self):
        # Exercise the real dev stop target without reading the worktree's dev cache.
        copyfile(self.repo / "Makefile", self.release / "Makefile")
        for name in ("stop.ts", "locked.py"):
            copyfile(self.repo / "scripts" / name, self.release / "scripts" / name)
        state = self.discovery.parent / "state.json"
        before = (state.read_bytes(), self.discovery.read_bytes())
        stopped = await asyncio.to_thread(
            subprocess.run,
            ["make", "stop"],
            cwd=self.release,
            env={**self.env, "UV_PYTHON": sys.executable},
            capture_output=True,
            timeout=15,
            check=False,
        )
        assert stopped.returncode == 0 and not stopped.stdout and not stopped.stderr
        assert (state.read_bytes(), self.discovery.read_bytes()) == before
        assert await self.call("status") == (0, "running")

    async def reject_invalid_policy(self):
        policy = self.release / "config/hosted-settings.toml"
        canonical = policy.read_text()
        try:
            for replacement in (
                None,
                "[",
                canonical.replace("caddy *", "caddy version*"),
                "symlink",
            ):
                policy.unlink(missing_ok=True)
                if replacement == "symlink":
                    policy.symlink_to(self.repo / "config/hosted-settings.toml")
                elif replacement is not None:
                    policy.write_text(replacement)
                assert await self.call("run") == (1, "")
                assert not self.discovery.parent.exists()
                assert not self.home.exists()
                for port in self.ports:
                    with socket.socket() as sock:
                        assert sock.connect_ex(("127.0.0.1", port)) != 0
        finally:
            policy.unlink(missing_ok=True)
            policy.write_text(canonical)
        self.home.mkdir(mode=0o700)
        installed = self.home / "settings.toml"
        try:
            installed.write_text(canonical + "\n")
            installed.chmod(0o600)
            assert await self.call("run") == (1, "")
            assert not self.discovery.parent.exists()
        finally:
            installed.unlink(missing_ok=True)
            self.home.rmdir()

    async def docker(self, *args):
        return await asyncio.to_thread(
            subprocess.run,
            ["docker", *args],
            env=self.docker_env,
            capture_output=True,
            timeout=45,
            check=False,
        )

    @asynccontextmanager
    async def builds_to_recover(self):
        from achilles.page_build import _BUILD_IMAGE
        from achilles.page_subprocesses import _ID, _build_labels

        if (await self.docker("image", "inspect", _BUILD_IMAGE)).returncode:
            assert (await self.docker("pull", "--quiet", _BUILD_IMAGE)).returncode == 0
        owned = []
        try:
            for root in (self.achilles, self.data / "foreign"):
                token = os.urandom(16).hex()
                labels = _build_labels(root, token)
                created = await self.docker(
                    "container",
                    "create",
                    "--pull",
                    "never",
                    "--network",
                    "none",
                    "--name",
                    f"page-build-{token}",
                    *(arg for label in labels.items() for arg in ("--label", "=".join(label))),
                    _BUILD_IMAGE,
                    "true",
                )
                cid = created.stdout.decode().strip()
                assert created.returncode == 0 and _ID.fullmatch(cid)
                owned.append(cid)
            yield tuple(owned)
        finally:
            for cid in owned:
                await self.docker("container", "rm", "--force", cid)
            for cid in owned:
                remaining = await self.docker(
                    "container", "ls", "--all", "--quiet", "--filter", f"id={cid}"
                )
                assert remaining.returncode == 0 and not remaining.stdout, (
                    "fixture container cleanup failed"
                )

    async def call(self, command):
        proc = await asyncio.create_subprocess_exec(
            *self.command,
            command,
            cwd=self.release,
            env=self.env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), 5)
            return proc.returncode, out.decode().strip()
        finally:
            if proc.returncode is None:
                proc.terminate()
                await asyncio.wait_for(proc.communicate(), 20)

    @asynccontextmanager
    async def run(self, captured, argv, routing, secrets, *, exit_child=None):
        proc = await asyncio.create_subprocess_exec(
            *self.command,
            "run",
            cwd=self.release,
            env=self.env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            state = self.data / "run/state.json"
            ready_state = None
            async with (
                httpx.AsyncClient(trust_env=False, timeout=0.5) as probe,
                asyncio.timeout(35),
            ):
                while not state.exists():
                    if proc.returncode is not None:
                        _, err = await proc.communicate()
                        reason = err.decode().strip()
                        known = {
                            "hosted operation failed",
                            "hosted readiness failed",
                            "invalid hosted configuration",
                            "hosted child exited",
                            "hosted pages project unavailable",
                            "hosted policy unavailable or invalid",
                        }
                        raise AssertionError(
                            (
                                reason
                                if reason in known
                                else "hosted supervisor exited during startup"
                            )
                            + (f": {ready_state}" if ready_state else "")
                        )
                    try:
                        response = await probe.get(self.origin + "/ready", headers=HEADER)
                        snapshot = response.json()
                        if response.status_code == 503 and all(
                            isinstance(snapshot.get(k), str) and snapshot[k] in states
                            for k, states in {
                                "zeta": ("connected", "unavailable"),
                                "fixed_session": ("attached", "unavailable"),
                                "interaction": ("supported", "unavailable"),
                                "relay": (
                                    "off",
                                    "joining",
                                    "live",
                                    "reconnecting",
                                    "degraded",
                                    "closed",
                                ),
                            }.items()
                        ):
                            ready_state = tuple(
                                snapshot[k]
                                for k in ("zeta", "fixed_session", "interaction", "relay")
                            )
                    except (httpx.HTTPError, ValueError, AttributeError):
                        pass
                    await asyncio.sleep(0.10)
            assert await self.call("status") == (0, "running")
            assert stat.S_IMODE(self.discovery.stat().st_mode) == 0o600
            doc = json.loads(self.discovery.read_text())
            secrets.extend((doc["controller_token"], doc["observer_token"]))
            routing.append(f"127.0.0.1:{doc['port']}")
            snapshot = state.read_text()
            captured.append(snapshot)
            leaders = [row["pid"] for row in json.loads(snapshot)["processes"][1:]]
            assert len(leaders) == 2
            for pid in (proc.pid, *leaders):
                argv.append(
                    subprocess.check_output(
                        ["/bin/ps", "-ww", "-p", str(pid), "-o", "args="], text=True
                    )
                )
            children = subprocess.check_output(
                ["/bin/ps", "-axww", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "args="],
                text=True,
            )
            owned = {}
            for row in children.splitlines():
                pid, parent, group, command = row.split(maxsplit=3)
                if int(parent) == int(group) and int(group) in leaders:
                    owned[int(parent)] = int(pid)
                    argv.append(command)
            assert set(owned) == set(leaders)
            yield
            if exit_child is not None:
                leader = leaders[exit_child]
                os.kill(owned[leader], signal.SIGTERM)
                await asyncio.wait_for(proc.wait(), 20)
        finally:
            if proc.returncode is None:
                proc.terminate()
            out, err = await asyncio.wait_for(proc.communicate(), 20)
            captured.extend(
                (
                    out.decode(),
                    err.decode(),
                    (self.data / "last-event").read_text()
                    if (self.data / "last-event").exists()
                    else "",
                )
            )
        assert proc.returncode == (1 if exit_child is not None else 0)
        if exit_child is not None:
            assert err.decode().strip() == "hosted child exited"
        assert not self.discovery.parent.exists(), "supervisor left runtime files"
        for port in self.ports:
            with socket.socket() as sock:
                assert sock.connect_ex(("127.0.0.1", port)) != 0, "supervisor left a listener"


async def seed(host, relay):
    # Bootstrap the durable join before asking the supervisor to require live relay.
    host.pages.mkdir(parents=True, mode=0o700)
    host.achilles.chmod(0o700)
    host.home.mkdir(mode=0o700)

    def create_project():
        registry = ProjectRegistry(host.home / "projects")
        try:
            return registry.create_project("fixture", "synthetic", host.pages)
        finally:
            registry._storage_lease.close()

    project = await asyncio.to_thread(create_project)
    receiver = await exchange_enrollment(
        ORIGIN, "receiver", relay.issue_token(), transport=relay.transport
    )
    await asyncio.to_thread(save_credential, host.home, receiver)
    backend = FakeBackend(
        [
            ScriptedTurn(
                tool_calls=[ToolCall("join", "relay", {"action": "join", "name": "runner"})]
            ),
            ScriptedTurn(content=[TextContent("joined")]),
        ]
    )
    with (
        patch.dict(
            os.environ,
            ZETA_HOME=str(host.home),
            ZETA_ACCOUNT_HOME=str(host.data / "accounts"),
            ZETA_TEST_SCRIPTED_PROVIDER="1",
        ),
        patch(
            "zeta.runtime.loop.relay.RelayBridge",
            partial(RelayBridge, transport=relay.transport),
        ),
    ):
        discovery = host.data / "bootstrap.json"
        server = await asyncio.to_thread(
            ZetaServer,
            home=host.home,
            cwd=host.pages,
            port=0,
            ws_port=0,
            ws_discovery=discovery,
            ws_origins=(host.origin,),
            provider="codex",
            model=MODEL,
            auto_memory=False,
            backend_factory=lambda *_: (backend, MODEL),
        )
        try:
            await server.start()
            doc = json.loads(discovery.read_text())
            async with connect(
                f"ws://127.0.0.1:{doc['port']}",
                origin=host.origin,
                proxy=None,
                subprotocols=["zeta.v1", f"zeta.bearer.{doc['controller_token']}"],
            ) as socket:
                peer = Client(socket)
                await peer.rpc(
                    "hello", protocol_version="1.2", features=[*FEATURES, "new_session_settings"]
                )
                # Model an existing Ask chat; hosted startup must retain its session mode.
                fixed = (
                    await peer.rpc(
                        "new_session", cwd=str(host.pages), model=MODEL, approval_mode="ask"
                    )
                )["session"]["session_id"]
                await peer.rpc("send", session_id=fixed, text="join synthetic relay")
                request = await peer.event("approval_request")
                await peer.rpc("approve", request_id=request["request_id"], scope="once")
                await peer.event("turn_end")
                assert (await peer.rpc("status"))["relay"]["state"] == "live"
        finally:
            await server.close()
    host.pointer.parent.mkdir(mode=0o700)
    host.pointer.write_text(json.dumps({"version": 1, "session_id": fixed}))
    host.pointer.chmod(0o600)
    return project.project_id, fixed, receiver.bearer


def relay_history(home, fixed, sender):
    # Read persisted history without connecting any browser or gateway client.
    manager = SessionManager(home)
    opened = manager.open(fixed, _read_only=True)
    try:
        rows = session_history(SimpleNamespace(opened=opened), {}, served_turn_end=True)["messages"]
    finally:
        opened.store.close()
        manager._storage_lease.close()
    ends = {
        row["data"]["turn_id"]: row["data"]["reason"]
        for row in rows
        if row.get("event") == "served_turn_end"
    }
    wakes = [
        (message["message_id"], row["data"]["turn_id"], cause["notification_id"])
        for row in rows
        if row.get("event") == "turn_start"
        for cause in row["data"].get("cause") or []
        for message in cause.get("messages", [])
        if message["sender"]["project"] == sender
    ]
    return wakes, ends


async def check_policy_metadata(release, cwd):
    settings = tomllib.loads((release / "config/hosted-settings.toml").read_text())
    deny = settings["approval"]["deny"]
    assert settings == {"yolo": True, "approval": {"deny": deny}}
    policy = ApprovalPolicy(always_deny=deny, default=ApprovalDecision.ALLOW)
    registry = ToolRegistry(cwd, skill_catalog=SkillCatalog(()), project_id="p_" + "0" * 32)
    try:
        register_relay(registry, lambda: None)
        registry.set_approval_policy(policy)
        assert not policy.notices
        for text in deny:
            rule = registry.resolve_approval_rule(text)
            assert str(rule) == text
            command = rule.subject_pattern.replace("*", "fixture").strip()
            capability = registry.resolve_call(rule.tool, {"command": command})
            assert policy.decide(capability) == ApprovalDecision.DENY
        ordinary = registry.resolve_call("bash", {"command": "printf synthetic-yolo"})
        assert policy.decide(ordinary) == ApprovalDecision.ALLOW
    finally:
        await registry.close()


async def scenario(captured, argv, routing, secrets, local_only):
    from achilles.pages import PageStore

    # Clean supervisor stop, Achilles child exit, Zeta child exit, final clean stop.
    cycles = (None, 1, 0, None)
    restarts = len(cycles) - 1
    assert os.environ.get("HOSTED_SOAK_RESTARTS") == str(restarts) == "3"

    temp = Path(os.environ["HOME"])
    relay = FakeRelay(
        lambda: (datetime.now(UTC) - datetime(2026, 1, 1, tzinfo=UTC)).total_seconds()
    )

    async def relay_app(request):
        result = await relay.handle(
            httpx.Request(
                request.method,
                str(request.url),
                headers=request.headers.raw,
                content=await request.body(),
            )
        )

        async def stream():
            try:
                async for chunk in result.aiter_raw():
                    yield chunk
            finally:
                await result.aclose()

        if not result.is_stream_consumed:
            return StreamingResponse(
                stream(), status_code=result.status_code, headers=result.headers
            )
        return Response(result.content, status_code=result.status_code, headers=result.headers)

    async with AsyncExitStack() as stack:
        relay_socket, relay_address = bind(stack)
        relay_asgi = Starlette(routes=[Route("/{path:path}", relay_app, methods=["GET", "POST"])])
        await stack.enter_async_context(serve(relay_asgi, relay_socket))
        front, front_address = bind(stack)
        public = f"https://{front_address}"
        host = HostedFixture(temp, free_port(), public, f"http://{relay_address}")
        await host.reject_invalid_policy()
        await check_policy_metadata(host.release, host.data)
        routing.extend((str(host.discovery), str(host.discovery.relative_to(host.data))))
        checked_in = host.release / "config/hosted-settings.toml"
        secrets.extend(
            line.strip().strip('",')
            for line in checked_in.read_text().splitlines()
            if line.strip().startswith(('"bash(', '"run_background('))
        )
        project, fixed, bearer = await seed(host, relay)
        secrets.append(bearer)
        address = f"receiver/{project}/runner"
        secrets.append(address)
        sender = await exchange_enrollment(
            ORIGIN, "sender", relay.issue_token(), transport=relay.transport
        )
        secrets.append(sender.bearer)
        store = PageStore(host.achilles)
        with store.transaction() as db:
            db.execute(
                "INSERT INTO page(id,route,title,created_at,updated_at) "
                "VALUES('synthetic-page','/synthetic-page','Synthetic page',"
                "datetime('now'),datetime('now'))"
            )
        (host.pages / "synthetic-page" / "workspace").mkdir(parents=True)
        mcp_tools = await stack.enter_async_context(browser_proxy(front, host))
        sender_client = await stack.enter_async_context(
            RelayClient(sender, transport=relay.transport)
        )
        source = await sender_client.join(project, "d" * 32, "peer")
        # The authenticated causal label may show the sender; service argv may not.
        local_only.append(source.address)
        prior_wakes = []
        exact, foreign = await stack.enter_async_context(host.builds_to_recover())
        for cycle, exit_child in enumerate(cycles):
            host.turns({"text": "wake handled"})
            async with host.run(captured, argv, routing, secrets, exit_child=exit_child):
                assert json.loads(host.pointer.read_text())["session_id"] == fixed
                assert (await host.docker("container", "inspect", exact)).returncode != 0
                assert (await host.docker("container", "inspect", foreign)).returncode == 0
                async with httpx.AsyncClient(trust_env=False) as http:
                    assert (await http.get(host.origin + "/live")).status_code == 204
                    assert (await http.get(host.origin + "/ready")).status_code == 403
                    ready = await http.get(host.origin + "/ready", headers=HEADER)
                    assert ready.status_code == 200 and ready.json()["ready"] is True
                    assert ready.json()["page_build_cleanup"] == "available"
                    assert (
                        await http.get(host.origin + "/api/zeta/discovery", headers=HEADER)
                    ).status_code == 404
                if cycle == 0:
                    await host.check_make_stop_isolation()
                    for origin, headers in ((public, {}), ("https://wrong.test", HEADER)):
                        try:
                            async with connect(
                                host.origin.replace("http:", "ws:") + "/api/zeta/socket",
                                origin=origin,
                                additional_headers=headers,
                                proxy=None,
                            ):
                                raise AssertionError("hosted identity allowed an invalid handshake")
                        except InvalidStatus as refusal:
                            assert refusal.response.status_code == 403
                    async with httpx.AsyncClient(trust_env=False) as http:
                        response = await http.post(host.origin + "/api/chats", json={"id": fixed})
                        assert response.status_code == 403
                ident = f"{cycle + 1:032x}"
                replay, _ = await asyncio.to_thread(relay_history, host.home, fixed, source.address)
                assert replay == prior_wakes, (
                    f"cycle {cycle}: prior wake history changed on reattach: {replay}"
                )
                await sender_client.send(source, ident, address, "info", "one delivery", BODY)
                try:
                    async with asyncio.timeout(12):
                        while True:
                            wakes, ends = await asyncio.to_thread(
                                relay_history, host.home, fixed, source.address
                            )
                            if any(msg == ident and turn in ends for msg, turn, _ in wakes):
                                break
                            await asyncio.sleep(0.05)
                except TimeoutError:
                    raise AssertionError(
                        f"cycle {cycle}: no terminal for {ident}; wakes={wakes}, ends={ends}"
                    ) from None
                assert wakes[:-1] == prior_wakes and wakes[-1][0] == ident, (
                    f"cycle {cycle}: expected only one new wake for {ident}; saw {wakes}"
                )
                assert ends[wakes[-1][1]] == "completed", (wakes[-1], ends[wakes[-1][1]])
                print(f"cycle {cycle}: durable relay turn completed", flush=True)
                prior_wakes = wakes
                if cycle == 0:
                    original = relay._active_streams(address)[0]
                    relay.close_stream(address=address)
                    await eventually(
                        lambda: any(
                            stream is not original for stream in relay._active_streams(address)
                        )
                    )
                    await fixed_settings_round_trip(host, fixed, captured)
                    await yolo_denies(host, fixed, captured)
                    await browser_journey(host, fixed, captured)
                    await asyncio.wait_for(mcp_tools.wait(), 10)
                    await competing_decisions(host, fixed, captured)
                else:
                    async with downstream(host.origin, host.public) as socket:
                        peer = Client(socket, captured)
                        hello = await peer.rpc(
                            "hello",
                            protocol_version="1.2",
                            features=[*INTERACTION, "home_settings_v1"],
                        )
                        assert hello["default_approval_mode"] == "ask"
                        assert (await peer.rpc("home_settings_get"))["settings"]["approval"] == {
                            "default": "ask",
                            "effective_default": "ask",
                        }
                    print(f"cycle {cycle}: saved Ask default survived restart")
        print(f"hosted a6: supervisor, browser, relay cause and {restarts} restarts passed")


@asynccontextmanager
async def browser_proxy(front, host):
    temp = Path(os.environ["HOME"])
    key, cert = temp / "test-key.pem", temp / "test-cert.pem"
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
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
            str(key),
            "-out",
            str(cert),
        ],
        check=True,
        capture_output=True,
        timeout=10,
    )
    mcp_tools = asyncio.Event()
    async with httpx.AsyncClient(trust_env=False) as http:

        async def proxy(request):
            headers = [
                (k, v) for k, v in request.headers.raw if k.lower() != b"tailscale-user-login"
            ]
            body = await request.body()
            result = await http.request(
                request.method,
                host.origin
                + request.url.path
                + ("?" + request.url.query if request.url.query else ""),
                headers=[*headers, (b"tailscale-user-login", LOGIN.encode())],
                content=body,
            )
            if (
                request.url.path == "/mcp/"
                and request.method == "POST"
                and result.status_code == 200
                and json.loads(body).get("method") == "tools/list"
                and result.json().get("result", {}).get("tools")
            ):
                mcp_tools.set()
            return Response(
                result.content,
                status_code=result.status_code,
                headers={
                    k: v
                    for k, v in result.headers.items()
                    if k not in {"content-encoding", "content-length", "transfer-encoding"}
                },
            )

        async def websocket(ws):
            async with downstream(host.origin, ws.headers["origin"]) as upstream:
                await ws.accept()

                async def write():
                    async for text in ws.iter_text():
                        await upstream.send(text)

                async def read():
                    async for text in upstream:
                        await ws.send_text(text)

                tasks = [asyncio.create_task(fn()) for fn in (read, write)]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)

        app = Starlette(
            routes=[
                WebSocketRoute("/api/zeta/socket", websocket),
                Route(
                    "/{path:path}", proxy, methods=["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"]
                ),
            ]
        )
        async with serve(app, front, ssl_keyfile=key, ssl_certfile=cert):
            yield mcp_tools


async def fixed_settings_round_trip(host, fixed, captured):
    async with asyncio.timeout(12), AsyncExitStack() as stack:
        peers = []
        for _ in range(2):
            peer = Client(
                await stack.enter_async_context(downstream(host.origin, host.public)), captured
            )
            await peer.rpc("hello", protocol_version="1.2", features=INTERACTION)
            joined = await peer.rpc("session_interaction_join", session_id=fixed)
            assert joined["interaction"] == {"session_id": fixed, "role": "participant"}
            peers.append(peer)
        left, right = peers
        target = {"session_id": fixed}
        initial = await left.rpc("session_settings", **target)
        assert initial == await right.rpc("session_settings", **target)
        assert initial["approval_mode"] == "ask"
        for peer in peers:
            status = await peer.rpc("status", **target)
            assert status["state"] == "idle" and status["session"]["session_id"] == fixed
        # Start the actual Ask -> Allow round trip from Allow so the first Ask is a change.
        for writer, mode in ((left, "allow"), (left, "ask"), (right, "allow")):
            settings = {"model": initial["model"], "approval_mode": mode}
            applied = await writer.rpc("set_settings", **target, approval_mode=mode)
            assert {key: applied[key] for key in settings} == settings
            for peer in peers:
                event = await peer.event("session_settings_changed")
                assert {key: event[key] for key in ("event", "session_id", "data")} == {
                    "event": "session_settings_changed",
                    **target,
                    "data": settings,
                }
                current = await peer.rpc("session_settings", **target)
                assert {key: current[key] for key in settings} == settings
        [denied] = await right.requests(
            ("set_settings", {**target, "approval_mode": "ask", "model": MODEL})
        )
        assert denied["error"] == {
            "code": -32602,
            "message": "Operation unavailable in hosted mode",
        }
        other = {"session_id": "0" * 32 if fixed != "0" * 32 else "1" * 32}
        for peer in peers:
            for method in ("session_settings", "status"):
                [wrong_id, extra] = await peer.requests(
                    (method, other), (method, {**target, "model": MODEL})
                )
                assert wrong_id["error"]["code"] == -32003
                assert extra["error"]["code"] == -32602
            [wrong_mode_target] = await peer.requests(
                ("set_settings", {**other, "approval_mode": "ask"})
            )
            assert wrong_mode_target["error"]["code"] == -32602
            assert (await peer.rpc("session_settings", **target))["approval_mode"] == "allow"
            assert not any(event["event"] == "session_settings_changed" for event in peer.events)
    async with asyncio.timeout(12), downstream(host.origin, host.public) as socket:
        reconnected = Client(socket, captured)
        await reconnected.rpc("hello", protocol_version="1.2", features=INTERACTION)

        async def refuse_without_interaction():
            replies = await reconnected.requests(
                ("session_settings", target),
                ("status", target),
                ("set_settings", {**target, "approval_mode": "ask"}),
            )
            assert [reply["error"]["code"] for reply in replies] == [-32003] * 3

        await refuse_without_interaction()
        await reconnected.rpc("session_interaction_join", **target)
        assert (await reconnected.rpc("session_settings", **target))["approval_mode"] == "allow"
        await reconnected.rpc("session_history_and_subscribe", **target)
        await refuse_without_interaction()
    print(
        "fixed chat: both participants observed Ask and Allow; reconnect, shape and scope checked"
    )


async def yolo_denies(host, fixed, captured):
    # The command is read-only even if the deny regresses. Assert Zeta's denial,
    # not a shell error (such as caddy missing from PATH).
    host.turns(
        {"tool": "bash", "args": {"command": "printf synthetic-yolo"}},
        {"tool": "bash", "args": {"command": "caddy version"}},
        {"tool": "run_background", "args": {"command": "caddy version"}},
        {"text": "synthetic policy probe complete"},
    )
    async with asyncio.timeout(12), downstream(host.origin, host.public) as socket:
        peer = Client(socket, captured)
        hello = await peer.rpc("hello", protocol_version="1.2", features=INTERACTION)
        assert hello["default_approval_mode"] == "allow"
        chat = (await peer.rpc("new_session", cwd=str(host.pages)))["session"]["session_id"]
        assert (await peer.rpc("session_settings", session_id=chat))["approval_mode"] == "allow"
        assert (await peer.rpc("status", session_id=chat))["session"]["session_id"] == chat
        [wrong_status] = await peer.requests(("status", {"session_id": fixed}))
        assert wrong_status["error"]["code"] == -32003
        assert (await peer.rpc("status"))["session"]["session_id"] == chat
        await peer.rpc("send", session_id=chat, text="synthetic policy probe")
        for tool, content, denied in (
            ("bash", "synthetic-yolo", False),
            ("bash", "tool execution denied", True),
            ("run_background", "tool execution denied", True),
        ):
            event = await peer.event("tool_end")
            assert event["tool_call"]["name"] == tool
            result = event["tool_result"]
            assert result["is_error"] is denied and content in result["content"], (
                f"hosted yolo: {tool} did not return the expected "
                f"{'policy denial' if denied else 'output'}"
            )
        await peer.event("turn_end")
        assert not any(event["event"] == "approval_request" for event in peer.events)
    print("hosted yolo: ordinary shell ran; operational bash and run_background denies held")


async def browser_journey(host, fixed, captured):
    host.turns(
        {"tool": "bash", "args": {"command": "true"}},
        {"text": "approved synthetic turn"},
        {"tool": "bash", "args": {"command": "true"}},
        {"text": "denied synthetic turn"},
        {"delay": 20},
        {"text": "ordinary synthetic reply"},
        {"text": "page synthetic reply"},
    )
    captured.extend(await capture_browser(host.public, fixed))


async def competing_decisions(host, fixed, captured):
    host.turns({"tool": "bash", "args": {"command": "true"}}, {"text": "decision settled"})
    async with asyncio.timeout(12), AsyncExitStack() as stack:
        peers = []
        for _ in range(2):
            socket = await stack.enter_async_context(downstream(host.origin, host.public))
            assert socket.subprotocol is None
            peer = Client(socket, captured)
            await peer.rpc("hello", protocol_version="1.2", features=INTERACTION)
            joined = await peer.rpc("session_interaction_join", session_id=fixed)
            assert joined["interaction"] == {"session_id": fixed, "role": "participant"}
            peers.append(peer)
        left, right = peers
        for method, params in (
            ("home_settings_update", {}),
            ("set_settings", {"session_id": fixed, "model": MODEL, "approval_mode": "allow"}),
            ("new_session", {"approval_mode": "allow"}),
            ("slash_run", {"text": "/relay-authority off", "session_id": fixed}),
        ):
            [denied] = await left.requests((method, params))
            assert denied["error"] == {
                "code": -32602,
                "message": "Operation unavailable in hosted mode",
            }
        [failure] = await left.requests((RAW, {}))
        assert failure["error"]["message"] == "Zeta request failed"
        await left.rpc("send", session_id=fixed, text="synthetic competing decisions")
        approval = await right.event("approval_request")
        params = {"request_id": approval["request_id"], "session_id": fixed}
        [persistent] = await left.requests(("approve", {**params, "scope": "always_tool"}))
        assert persistent["error"]["code"] == -32602
        answers = await asyncio.gather(
            left.requests(("approve", {**params, "scope": "once"})),
            right.requests(("deny", params)),
        )
        assert sum("result" in reply for [reply] in answers) == 1
        assert [reply["error"]["code"] for [reply] in answers if "error" in reply] == [-32006]
        await right.event("turn_end")


def main():
    assert Path(achilles.__file__).resolve().is_relative_to(Path.cwd() / "src")
    assert (
        Path(zeta.__file__)
        .resolve()
        .is_relative_to(Path(os.environ["HOSTED_ZETA_CHECKOUT"]).resolve())
    )
    captured, argv, routing, local_only = [], [], [], []
    secrets = [ACCOUNT, RAW, "zeta.bearer."]

    stdout, stderr, logs = io.StringIO(), io.StringIO(), io.StringIO()
    handler = logging.StreamHandler(logs)
    # The production supervisor discards upstream child output. Capture Achilles, not
    # the fixture's in-process Zeta logger (which logs its own listener addresses).
    handler.addFilter(lambda record: not record.name.startswith("zeta"))
    logging.getLogger().addHandler(handler)
    try:
        with redirect_stdout(stdout), redirect_stderr(stderr):
            asyncio.run(
                asyncio.wait_for(scenario(captured, argv, routing, secrets, local_only), 120)
            )
    finally:
        logging.getLogger().removeHandler(handler)
        diagnostics = stdout.getvalue() + stderr.getvalue() + logs.getvalue()
        assert not any(secret in diagnostics for secret in [BODY, *routing, *secrets]), (
            "sensitive value in diagnostics"
        )
        for name, values in (("private routing", routing), ("private payload", secrets)):
            for index, value in enumerate(values):
                assert not any(value in frame for frame in captured), (
                    f"{name} sentinel #{index} in downstream capture"
                )
        assert not any(
            secret in command for secret in [BODY, *secrets, *local_only] for command in argv
        ), "sensitive value in local process arguments"
        assert not any(re.search(r"wss?://[^/\s]+@", command) for command in argv), (
            "credentialed websocket URL in local process arguments"
        )
    print(stdout.getvalue(), end="")


if __name__ == "__main__":
    main()
