"""Private Zeta controller lifecycle and hosted WebSocket transport."""

import asyncio
import json
import logging
import os
import re
import secrets
import stat
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from pathlib import Path

from starlette.websockets import WebSocket, WebSocketDisconnect
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

_LIMIT = 1 << 20
_ID = re.compile(r"[0-9a-f]{32}")
_POINTER = "fixed-session.json"
_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_RELAY_STATES = {"off", "joining", "live", "reconnecting", "degraded", "closed"}
_FEATURES = [
    "multi_controller",
    "session_replay_seq",
    "session_cwd",
    "resume_attach",
    "approval_reconnect",
    "turn_reconnect",
    "shared_session_interaction",
]
_TRANSPORT_FAILURE = (OSError, WebSocketException, TimeoutError)

# Even DEBUG must not log handshake headers, frame bodies or close reasons.
_WIRE_LOG = logging.Logger(__name__ + ".wire")
_WIRE_LOG.addHandler(logging.NullHandler())


class _Invalid(ValueError):
    pass


class _RPCError(_Invalid):
    def __init__(self, code):
        self.code = code


def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise _Invalid
    return obj


def _invalid_constant(_):
    raise _Invalid


def _object(raw):
    value = json.loads(raw, object_pairs_hook=_unique, parse_constant=_invalid_constant)
    if not isinstance(value, dict):
        raise _Invalid
    return value


def _private(meta, test, mode):
    if not test(meta.st_mode) or stat.S_IMODE(meta.st_mode) != mode or meta.st_uid != os.getuid():
        raise _Invalid


def _private_json(path, limit, *, dir_fd=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    with os.fdopen(fd, "rb") as stream:
        meta = os.fstat(stream.fileno())
        _private(meta, stat.S_ISREG, 0o600)
        if meta.st_nlink != 1 or meta.st_size > limit:
            raise _Invalid
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise _Invalid
        return _object(raw)


@contextmanager
def _pointer_dir(home, expected):
    root = os.open(home, _DIRECTORY)
    try:
        _private(os.fstat(root), stat.S_ISDIR, 0o700)
        fresh = False
        if expected is None:
            try:
                os.mkdir("hosted", 0o700, dir_fd=root)
                os.fsync(root)
                fresh = True
            except FileExistsError:
                pass
        fd = os.open("hosted", _DIRECTORY, dir_fd=root)
        try:
            _private(os.fstat(fd), stat.S_ISDIR, 0o700)
            # An existing directory without its pointer is not a first start.
            try:
                fixed = None if fresh else _read_pointer(fd)
            except OSError:
                raise _Invalid from None
            if expected is not None and fixed != expected:
                raise _Invalid
            yield fd, fixed
        finally:
            os.close(fd)
    finally:
        os.close(root)


def _read_pointer(fd):
    doc = _private_json(_POINTER, 256, dir_fd=fd)
    if doc.keys() != {"version", "session_id"} or type(doc["version"]) is not int:
        raise _Invalid
    if doc["version"] != 1 or not _valid_id(doc["session_id"]):
        raise _Invalid
    return doc["session_id"]


def _valid_id(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _project_session_id(result):
    session = result.get("session")
    if (
        not isinstance(session, dict)
        or not _valid_id(session.get("session_id"))
        or not isinstance(session.get("project_id"), str)
        or not session["project_id"]
        or session.get("parent_session_id") is not None
    ):
        raise _Invalid
    return session["session_id"]


def _save_pointer(fd, session_id):
    name = "." + secrets.token_hex(16)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    with os.fdopen(os.open(name, flags, 0o600, dir_fd=fd), "wb") as stream:
        try:
            stream.write(json.dumps({"version": 1, "session_id": session_id}).encode())
            stream.flush()
            os.fsync(stream.fileno())
            # Publish atomically without ever overwriting another pointer.
            os.link(name, _POINTER, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
        finally:
            os.unlink(name, dir_fd=fd)
    os.fsync(fd)


def _denied(request, fixed):
    method, params = request.get("method"), request.get("params")
    if method == "home_settings_update":
        if not isinstance(params, dict) or params.keys() != {"expected_revision", "changes"}:
            return True
        revision, changes = params["expected_revision"], params["changes"]
        return not (
            isinstance(revision, str)
            and re.fullmatch(r"sha256:[0-9a-f]{64}", revision)
            and isinstance(changes, list)
            and len(changes) == 1
            and isinstance(change := changes[0], dict)
            and change.keys() == {"key", "value"}
            and change["key"] == "approval.default"
            and change["value"] in ("ask", "allow")
        )
    if method == "session_interaction_join":
        return params != {"session_id": fixed}
    if method == "session_settings" or (
        method == "status" and isinstance(params, dict) and "session_id" in params
    ):
        # Zeta binds exact reads to the current interaction or the socket's owned session.
        return not (
            isinstance(params, dict)
            and params.keys() == {"session_id"}
            and _valid_id(params["session_id"])
        )
    if method == "set_settings":
        participant = {"session_id", "approval_mode"}
        owner = participant | {"model"}
        if not isinstance(params, dict) or params.keys() not in (participant, owner):
            return True
        session_id = params["session_id"]
        if not _valid_id(session_id) or params["approval_mode"] not in ("ask", "allow"):
            return True
        if session_id == fixed:
            return params.keys() != participant
        return not (
            params.keys() == owner
            and isinstance(params["model"], str)
            and bool(params["model"].strip())
        )
    if not isinstance(params, dict):
        return False
    if method == "new_session" and "approval_mode" in params:
        return True
    if method == "approve" and params.get("scope") == "always_tool":
        return True
    text = params.get("text")
    if method == "slash_run" and isinstance(text, str):
        first = text.partition("\n")[0]
        exact = first.split(maxsplit=1)[:1] == ["/relay-authority"]
        # Zeta splits after the slash, so a space after it is the same command.
        native = first.startswith("/") and first[1:].split(maxsplit=1)[:1] == ["relay-authority"]
        if exact or native:
            return True
    target = params.get("session_id")
    if not isinstance(target, str) or not target:
        return False
    # Resume and delete resolve prefixes; neither may acquire or remove the fixed chat.
    if method == "resume":
        return len(target) >= 4 and fixed.startswith(target)
    if method in {"delete_session", "rename_session", "repair_transcript"}:
        return fixed.startswith(target)
    return method in {"hello", "session_park", "session_reclaim"} and target == fixed


def _request_id(value):
    return value if type(value) in (str, int) else None


def _error(request, code, message, data=None):
    error = {"code": code, "message": message}
    if data:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": _request_id(request.get("id")), "error": error}


def _bounded_error(frame):
    upstream = frame["error"]
    code = upstream.get("code") if isinstance(upstream, dict) else None
    data = upstream.get("data") if isinstance(upstream, dict) else None
    safe = {}
    if isinstance(data, dict):
        # Keep the discriminants clients use to recover, not upstream free text.
        for key, values in (
            (
                "code",
                (
                    "session_controlled",
                    "session_not_found",
                    "session_out_of_scope",
                    "stale_history_snapshot",
                    "stale_revision",
                    "stale_event_sequence",
                    "host_binding_required",
                    "content_not_found",
                    "child_run_not_found",
                ),
            ),
            ("reason", ("resident_limit", "parked_limit", "session_interaction_active")),
            ("outcome", ("accepted", "dropped", "refused", "applied")),
        ):
            if data.get(key) in values:
                safe[key] = data[key]
        if _valid_id(data.get("session_id")):
            safe["session_id"] = data["session_id"]
    return _error(frame, code if type(code) is int else -32000, "Zeta request failed", safe)


def _downstream_frame(raw, private, service_address):
    frame = _object(raw)
    decoded = json.dumps(frame, ensure_ascii=False)
    if any(marker in raw or marker in decoded for marker in private):
        raise _Invalid
    # The resident address can appear both in metadata and in tool history text.
    if service_address is not None:
        marker = json.dumps(service_address, ensure_ascii=False)[1:-1]
        if marker in decoded:
            raw = decoded.replace(marker, "[hosted relay address]")
            frame = _object(raw)
    if "error" in frame:
        return json.dumps(_bounded_error(frame))
    params = frame.get("params")
    if frame.get("method") == "event" and isinstance(params, dict):
        if params.get("event") == "error":
            error = params.get("error")
            data = params.get("data")
            # Account recovery uses the typed auth error and the provider hint.
            auth = isinstance(error, dict) and error.get("code") == "auth_error"
            provider = data.get("login_provider") if isinstance(data, dict) else None
            params["error"] = {
                "code": "auth_error" if auth else "unknown",
                "message": "Account sign-in required." if auth else "Zeta request failed",
            }
            params["data"] = (
                {"login_provider": provider} if provider in ("claude", "codex", "openai") else {}
            )
            return json.dumps(frame)
        if params.get("event") == "project_inbox_health" and isinstance(params.get("data"), dict):
            if params["data"].get("reason") is not None:
                params["data"]["reason"] = "Project inbox unavailable"
                return json.dumps(frame)
    result = frame.get("result")
    if isinstance(result, dict):
        if result.get("server") == "zeta" and "protocol_version" in result and "notices" in result:
            del result["notices"]
            return json.dumps(frame)
        relay = result.get("relay")
        if isinstance(relay, dict) and relay.get("last_error") is not None:
            relay["last_error"] = "Relay unavailable"
            return json.dumps(frame)
    return raw


@dataclass(frozen=True)
class HostedZetaStatus:
    connected: bool = False
    relay: str = "off"
    attached: bool = False
    interaction: bool = False

    @property
    def ready(self) -> bool:
        return self.connected and self.attached and self.interaction and self.relay == "live"


class _Resident:
    def __init__(self, socket):
        self.socket = socket
        self.sequence = 0

    async def request(self, method, **params):
        self.sequence += 1
        ident = self.sequence
        async with asyncio.timeout(10):
            await self.socket.send(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": ident,
                        "method": method,
                        "params": params,
                    }
                )
            )
            while True:
                raw = await self.socket.recv()
                if not isinstance(raw, str):
                    raise _Invalid
                frame = _object(raw)
                if frame.get("id") != ident:
                    continue
                if isinstance(frame.get("error"), dict):
                    raise _RPCError(frame["error"].get("code"))
                result = frame.get("result")
                if not isinstance(result, dict):
                    raise _Invalid
                return result


class HostedZetaGateway:
    def __init__(self, discovery: Path, home: Path, cwd: Path, origin: str, register_fixed=None):
        self._discovery = discovery
        self._home = home
        self._cwd = cwd
        self._origin = origin
        self._fixed = None
        self._register_fixed = register_fixed
        self._health = HostedZetaStatus()
        self._service_relay_address = None
        self._resident = None
        self._bridges = set()
        self._closing = False

    def status(self) -> HostedZetaStatus:
        return self._health

    @asynccontextmanager
    async def _connect(self):
        doc = _private_json(self._discovery, 8192)
        port = doc.get("port")
        controller, observer = doc.get("controller_token"), doc.get("observer_token")
        if type(port) is not int or not 1 <= port <= 65535:
            raise _Invalid
        if not all(
            isinstance(t, str) and re.fullmatch(r"[A-Za-z0-9_-]{16,256}", t)
            for t in (controller, observer)
        ):
            raise _Invalid
        url = f"ws://127.0.0.1:{port}"
        async with connect(
            url,
            subprotocols=["zeta.v1", f"zeta.bearer.{controller}"],
            origin=self._origin,
            proxy=None,
            compression=None,
            max_size=_LIMIT,
            max_queue=4,
            open_timeout=2,
            close_timeout=1,
            logger=_WIRE_LOG,
        ) as upstream:
            if upstream.subprotocol != "zeta.v1":
                raise _Invalid
            yield upstream, (controller, observer, f"127.0.0.1:{port}", str(self._discovery))

    async def start(self) -> None:
        started = asyncio.get_running_loop().create_future()
        self._resident = asyncio.create_task(self._run(started))
        try:
            if await started:
                return
        except BaseException:
            await self.close()
            raise
        await self.close()
        raise RuntimeError("hosted Zeta startup failed")

    async def close(self) -> None:
        self._closing = True
        tasks = set(self._bridges)
        if self._resident is not None:
            tasks.add(self._resident)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._resident = None
        self._health = HostedZetaStatus()

    async def _run(self, started):
        try:
            # Do not reserve the first-start directory until Zeta is available.
            deadline = asyncio.get_running_loop().time() + 15
            while True:
                try:
                    async with self._connect() as (socket, _):
                        resident = _Resident(socket)
                        self._health = HostedZetaStatus(connected=True)
                        fixed = await self._attach_resident(resident)
                        while True:
                            status = await resident.request("status", session_id=fixed)
                            relay = status.get("relay", {})
                            state = relay.get("state")
                            address = relay.get("address")
                            if _project_session_id(status) != fixed:
                                raise _Invalid
                            if isinstance(address, str) and address:
                                self._service_relay_address = address
                            self._health = HostedZetaStatus(
                                connected=True,
                                relay=state
                                if isinstance(state, str) and state in _RELAY_STATES
                                else "off",
                                attached=True,
                                interaction=True,
                            )
                            if not started.done():
                                started.set_result(True)
                            try:
                                await asyncio.wait_for(socket.wait_closed(), 1)
                            except TimeoutError:
                                continue
                            break
                except _TRANSPORT_FAILURE:
                    if not started.done() and asyncio.get_running_loop().time() >= deadline:
                        return
                finally:
                    self._health = HostedZetaStatus()
                await asyncio.sleep(0.25)
        except (ValueError, TypeError, AttributeError, RecursionError):
            # A bad pointer or incompatible resident response isn't a reason to create again.
            pass
        finally:
            if not started.done():
                started.set_result(False)

    @property
    def fixed_session_id(self) -> str | None:
        return self._fixed

    async def _attach_resident(self, resident):
        hello = await resident.request("hello", protocol_version="1.2", features=_FEATURES)
        if (
            hello.get("enforce_approvals") is not False
            or hello.get("default_approval_mode") not in ("allow", "ask")
            or hello.get("persistent_approval_grants_allowed") is not True
        ):
            raise _Invalid
        if not set(_FEATURES) <= set(hello.get("capabilities", {}).get("features", ())):
            raise _Invalid
        self._health = HostedZetaStatus(connected=True, interaction=True)
        with _pointer_dir(self._home, self._fixed) as (fd, fixed):
            if fixed is None:
                result = await resident.request("new_session", cwd=str(self._cwd))
                fixed = _project_session_id(result)
                _save_pointer(fd, fixed)
                if _read_pointer(fd) != fixed:
                    raise _Invalid
            else:
                result = await resident.request("resume", session_id=fixed)
                if _project_session_id(result) != fixed:
                    raise _Invalid
        await self._authority(resident, fixed)
        if self._register_fixed is not None:
            await asyncio.to_thread(self._register_fixed, fixed)
        self._fixed = fixed
        return fixed

    async def _authority(self, resident, fixed):
        params = {"session_id": fixed}
        async with asyncio.timeout(15):
            while True:
                try:
                    result = await resident.request(
                        "slash_run", **params, text="/relay-authority on"
                    )
                    break
                except _RPCError as error:
                    if error.code != -32004:
                        raise
                    await asyncio.sleep(0.25)
        if result != {"kind": "output", "text": "relay authority: trusted_assignment"}:
            raise _Invalid
        settings = await resident.request("session_settings", **params)
        if settings.get("relay_authority") != "trusted_assignment":
            raise _Invalid

    async def websocket(self, websocket: WebSocket) -> None:
        if self._closing or self._fixed is None or not self._health.attached:
            await websocket.close(code=1013)
            return
        task = asyncio.current_task()
        self._bridges.add(task)
        code = 1011
        try:
            async with self._connect() as (upstream, private):
                await websocket.accept()
                code = await self._bridge(websocket, upstream, private)
        except asyncio.CancelledError:
            code = 1001
            raise
        except (
            OSError,
            WebSocketException,
            TimeoutError,
            ValueError,
            RecursionError,
            WebSocketDisconnect,
        ):
            pass
        finally:
            self._bridges.discard(task)
            try:
                await websocket.close(code=code)
            except (OSError, RuntimeError, WebSocketDisconnect):
                pass

    async def _bridge(self, websocket, upstream, private):
        # Only one task writes downstream at a time, including local denials.
        output = asyncio.Lock()

        async def down():
            while True:
                event = await websocket.receive()
                if event["type"] == "websocket.disconnect":
                    return 1000
                raw = event.get("text")
                if raw is None:
                    return 1003
                if len(raw.encode()) > _LIMIT:
                    return 1009
                try:
                    request = _object(raw)
                except (ValueError, RecursionError):
                    return 1007
                if _denied(request, self._fixed):
                    reply = _error(request, -32602, "Operation unavailable in hosted mode")
                    async with output:
                        await websocket.send_json(reply)
                else:
                    await upstream.send(raw)

        async def up():
            async for raw in upstream:
                if not isinstance(raw, str):
                    return 1003
                async with output:
                    await websocket.send_text(
                        _downstream_frame(raw, private, self._service_relay_address)
                    )
            return 1000

        tasks = {asyncio.create_task(down()), asyncio.create_task(up())}
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            return next(iter(done)).result()
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
