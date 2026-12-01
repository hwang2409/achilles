from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import stat
import subprocess
import tempfile
import threading
import time
from collections.abc import Awaitable, Callable
from contextlib import ExitStack, suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .page_activation import ActivationError
from .page_build import _BUILD_IMAGE
from .page_data import PageDataError
from .page_secrets import SecretRedactor
from .pages import PageStore, page_manifest

_BODY = 1024 * 1024
_FRAME = 2 * _BODY
_LOG_BYTES = 64 * 1024
_LOG_CHARS = 2000
_ARTIFACT = 16 * _BODY
_HEARTBEAT_DEADLINE = 30
_START_DEADLINE = 20
_OWNER = "achilles.owner"
_PAGE = "achilles.page-runtime"
_HOME = "achilles.runtime-home"
_WARM = threading.BoundedSemaphore(4)
_ACTIVE = threading.BoundedSemaphore(2)
_JOB = threading.BoundedSemaphore(1)
_IMAGE_LOCK = threading.Lock()
_ADMISSION_SECONDS = 5
_LOG = logging.getLogger(__name__)
_CHILD_ERRORS = {
    "export_not_found",
    "handler_exit",
    "handler_failed",
    "handler_log_overflow",
    "handler_protocol",
    "handler_timeout",
    "result_too_large",
}


class PageRuntimeError(Exception):
    def __init__(self, code: str, message: str | None = None):
        self.code = code
        self.message = message  # a job handler's redacted thrown message, if any
        super().__init__(code)


def _loopback(host: str | None) -> bool:
    # A hostname can be resolved differently by the OS and the Docker daemon.
    try:
        return host == "localhost" or (host is not None and ipaddress.ip_address(host).is_loopback)
    except ValueError:
        return False


def _docker(
    *args: str, timeout: float = 15, input: bytes | None = None
) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["docker", *args], capture_output=True, input=input, timeout=timeout, check=False
    )


def _checked(*args: str, timeout: float = 15) -> None:
    if _docker(*args, timeout=timeout).returncode:
        raise PageRuntimeError("runner_unavailable")


_FIREWALL_DOCKERFILE = f"""FROM {_BUILD_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends nftables \
    && rm -rf /var/lib/apt/lists/*
""".encode()
_FIREWALL_LABEL = "achilles.page-firewall-image"


def _firewall_image() -> str:
    digest = hashlib.sha256(_FIREWALL_DOCKERFILE).hexdigest()
    tag = f"achilles-page-firewall:{digest[:16]}"
    with _IMAGE_LOCK:
        result = _docker("image", "inspect", "--format", "{{.Id}}", tag)
        if result.returncode:
            built = _docker(
                "build",
                "-t",
                tag,
                "--label",
                f"{_FIREWALL_LABEL}={digest}",
                "-",
                input=_FIREWALL_DOCKERFILE,
                timeout=180,
            )
            if built.returncode:
                raise PageRuntimeError("runner_firewall_unavailable")
        result = _docker(
            "image",
            "inspect",
            "--format",
            f'{{{{.Id}}}} {{{{index .Config.Labels "{_FIREWALL_LABEL}"}}}}',
            tag,
        )
    ident, _, label = result.stdout.decode().strip().partition(" ")
    if result.returncode or label != digest or not re.fullmatch(r"sha256:[a-f0-9]{64}", ident):
        raise PageRuntimeError("runner_firewall_unavailable")
    return ident


def _firewall_rules(gateway: ipaddress.IPv4Address) -> bytes:
    # Block destinations, not just DNS aliases. Run before Docker's DNS DNAT on loopback.
    return f"""add table inet achilles
add chain inet achilles output {{ type filter hook output priority -150; policy accept; }}
add rule inet achilles output oifname lo ip daddr 127.0.0.11 udp dport 53 accept
add rule inet achilles output oifname lo ip daddr 127.0.0.11 tcp dport 53 accept
add rule inet achilles output oifname lo ip daddr 127.0.0.1 accept
add rule inet achilles output ip daddr {gateway} drop
add rule inet achilles output ip daddr {{ 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 }} drop
add rule inet achilles output ip6 daddr {{ ::/128, ::1/128, fc00::/7, fe80::/10, ff00::/8 }} drop
add chain inet achilles input {{ type filter hook input priority 0; policy drop; }}
add rule inet achilles input iifname lo accept
add rule inet achilles input ct state established,related accept
""".encode()  # noqa: E501


def _remove_owned(kind: str, name: str, owner: str | None, *, home: str | None = None) -> None:
    labels = ".Config.Labels" if kind == "container" else ".Labels"
    fmt = f'{{{{.Id}}}} {{{{index {labels} "{_OWNER}"}}}}'
    if home is not None:
        fmt += f' {{{{index {labels} "{_HOME}"}}}}'
    result = _docker(kind, "inspect", "--format", fmt, name)
    if result.returncode and (b"No such" in result.stderr or b"not found" in result.stderr):
        return
    ident, _, values = result.stdout.decode().strip().partition(" ")
    actual_owner, _, actual_home = values.partition(" ")
    authorized = (
        actual_owner == owner
        if owner is not None
        else home is not None and re.fullmatch(r"[a-f0-9]{32}", actual_owner) is not None
    )
    if (
        result.returncode
        or not authorized
        or actual_home != (home or "")
        or not re.fullmatch(r"[a-f0-9]{64}", ident)
    ):
        raise PageRuntimeError("runner_cleanup_failed")
    _checked(kind, "rm", *(["-f"] if kind == "container" else []), ident)


def _sweep(home: str) -> None:
    # The app holds PageStore.serve_lock before recovery and until runtime teardown.
    for kind in ("container", "network"):
        result = _docker(
            kind,
            "ls",
            *(["--all"] if kind == "container" else []),
            "--quiet",
            "--no-trunc",
            "--filter",
            f"label={_HOME}={home}",
        )
        if result.returncode:
            raise PageRuntimeError("runner_unavailable")
        for ident in result.stdout.decode().splitlines():
            if not re.fullmatch(r"[a-f0-9]{64}", ident):
                raise PageRuntimeError("runner_cleanup_failed")
            _remove_owned(kind, ident, None, home=home)


# Waits for EOF on stdin, which the kernel delivers when this process exits by any means, even
# SIGKILL, then removes this process's containers before their networks.
_REAPER = (
    'cat >/dev/null; c=$(docker ps -aq --filter "label=$1"); [ -z "$c" ] || docker rm -f $c; '
    'n=$(docker network ls -q --filter "label=$1"); [ -z "$n" ] || docker network rm $n'
)


def _start_reaper(owner: str) -> subprocess.Popen:
    return subprocess.Popen(
        ["sh", "-c", _REAPER, "achilles-reaper", f"{_OWNER}={owner}"],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,  # survives a signal sent to this process group
    )


def _supervisor() -> Path:
    installed = Path(__file__).with_name("page-runner.ts")
    return installed if installed.is_file() else installed.parents[2] / "scripts/page-runner.ts"


def _stage(store: PageStore, page: str, revision: int, destination: Path) -> bool:
    # Stage only the selected bundle, not a page-controlled directory or symlink target.
    code = store.page_code(page, revision=revision)
    digest = code["server_digest"] if code else None
    if not digest or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise PageRuntimeError("artifact_unavailable")
    with ExitStack() as stack:
        root = os.open(store.root, os.O_RDONLY | os.O_DIRECTORY)
        stack.callback(os.close, root)
        parent = os.open("bundles", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
        stack.callback(os.close, parent)
        fd = os.open(f"{digest}.mjs", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        source = stack.enter_context(os.fdopen(fd, "rb"))
        st = os.fstat(fd)
        if (
            not stat.S_ISREG(st.st_mode)
            or stat.S_IMODE(st.st_mode) != 0o600
            or st.st_uid != os.getuid()
            or st.st_nlink != 1
            or st.st_size > _ARTIFACT
        ):
            raise PageRuntimeError("artifact_unavailable")
        bundle = source.read(_ARTIFACT + 1)
        if len(bundle) > _ARTIFACT or hashlib.sha256(bundle).hexdigest() != digest:
            raise PageRuntimeError("artifact_unavailable")
    for path, data in (("supervisor.ts", _supervisor().read_bytes()), ("server.mjs", bundle)):
        with os.fdopen(
            os.open(destination / path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb"
        ) as f:
            f.write(data)
    return "sql" in page_manifest(code).get("capabilities", [])


def _json(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def _reject_constant(_value: str) -> None:
    raise ValueError("not JSON")


async def _read_frame(stream: asyncio.StreamReader) -> dict:
    wire = await stream.readuntil(b"\n")
    if len(wire) > _FRAME:
        raise PageRuntimeError("runner_unavailable")
    frame = json.loads(wire.decode("utf-8"), parse_constant=_reject_constant)
    if not isinstance(frame, dict) or type(frame.get("v")) is not int or frame["v"] != 1:
        raise PageRuntimeError("runner_unavailable")
    return frame


@dataclass
class _Invocation:
    page: str
    revision: int
    id: str
    token: str
    deadline: float
    result: asyncio.Future
    logs: Callable[[str], None] | None = None
    trace_id: str | None = None
    redactor: SecretRedactor | None = None

    task: asyncio.Task | None = None
    sql: bool = False
    sql_deadline: float = 0
    capability_calls: int = 0
    job: Any = None
    lease_stopped: Callable[[], bool] = lambda: False

    def stopped(self):
        return (
            self.task is None
            or self.task.cancelling()
            or time.monotonic() >= self.sql_deadline
            or self.lease_stopped()
        )

    def authenticate(self, frame: dict, now: float) -> None:
        token = frame.get("token")
        if (
            self.result.done()
            or now >= self.deadline
            or frame.get("id") != self.id
            or frame.get("page") != self.page
            or type(frame.get("revision")) is not int
            or frame["revision"] != self.revision
            or not isinstance(token, str)
            or not re.fullmatch(r"[a-f0-9]{64}", token)
            or not hmac.compare_digest(token, self.token)
        ):
            raise PageRuntimeError("runner_unavailable")

    def accept(self, frame: dict, now: float) -> None:
        self.authenticate(frame, now)
        message = frame.get("message")
        if (
            len(frame) != (8 if self.logs is not None else 7) + ("message" in frame)
            or (
                self.logs is not None
                and (not isinstance(frame.get("logs"), str) or len(frame["logs"]) > _LOG_BYTES)
            )
            or (
                "message" in frame
                and (frame.get("error") != "handler_failed" or not isinstance(message, str))
            )
        ):
            raise PageRuntimeError("runner_unavailable")
        redact = (self.redactor or SecretRedactor()).redact
        if self.logs is not None:
            logs = redact(frame["logs"])
            if self.job is not None:
                self.logs(redact(self.job.clean_logs(logs)))
            else:
                self.logs(logs[:_LOG_CHARS])
        if "value" in frame and len(_json(frame["value"])) <= _BODY:
            value = redact(frame["value"])
            if self.job is not None:
                value = redact(self.job.clean_output(value))
            if len(_json(value)) > _BODY:
                self.result.set_result(("result_too_large", None))
            else:
                self.result.set_result((None, value))
        elif isinstance(frame.get("error"), str) and frame["error"] in _CHILD_ERRORS:
            if message and self.job is not None:
                message = redact(self.job.clean_message(redact(message)))
            else:
                message = None  # route errors stay codes
            self.result.set_result((frame["error"], message))
        else:
            raise PageRuntimeError("runner_unavailable")


class _Runner:
    def __init__(self, runtime: PageRuntime, page: str, revision: int, job: bool):
        self.runtime = runtime
        self.page = page
        self.revision = revision
        self.key = (page, job)
        self.name = f"achilles-page-{runtime.owner}-{page}" + (
            "-job-runner" if job else "-route-runner"
        )
        self.setup_name = self.name + "-setup"
        self.app: asyncio.subprocess.Process | None = None
        self.invocation: _Invocation | None = None
        self.sql = False
        self.busy = True
        self.stopping = False
        self.idle_since = time.monotonic()
        self.dispose_lock = asyncio.Lock()
        self.cleaned = False
        self.ready = asyncio.Event()
        self.error: str | None = None
        self.task = asyncio.create_task(self._run())

    def _start(self, directory: Path) -> None:
        try:
            self.sql = _stage(self.runtime.store, self.page, self.revision, directory)
        except OSError:
            raise PageRuntimeError("artifact_unavailable") from None
        firewall = _firewall_image()
        labels = [
            "--label",
            f"{_OWNER}={self.runtime.owner}",
            "--label",
            f"{_PAGE}={self.page}",
            "--label",
            f"{_HOME}={self.runtime.home}",
        ]
        _checked("network", "create", "--driver", "bridge", "--ipv6=false", *labels, self.name)
        _checked(
            "run",
            "-d",
            "--name",
            self.name,
            *labels,
            f"--network={self.name}",
            "--add-host=host.docker.internal:127.0.0.1",
            "--init",
            "--read-only",
            "--ipc=none",
            "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--restart=no",
            "--memory=512m",
            "--memory-swap=512m",
            "--cpus=1",
            "--pids-limit=128",
            "--log-driver=none",
            "--user",
            f"{os.getuid()}:{os.getgid()}",
            "--mount",
            f"type=bind,src={directory}/supervisor.ts,dst=/run/achilles-supervisor.ts,readonly",
            "--mount",
            f"type=bind,src={directory}/server.mjs,dst=/run/achilles-server.mjs,readonly",
            "--workdir=/tmp",
            "--env=HOME=/tmp/home",
            "--entrypoint=/bin/sleep",
            _BUILD_IMAGE,
            "infinity",
            timeout=90,
        )
        gateway_result = _docker(
            "network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", self.name
        )
        try:
            gateway = ipaddress.IPv4Address(gateway_result.stdout.decode().strip())
        except ValueError:
            raise PageRuntimeError("runner_firewall_unavailable") from None
        if gateway_result.returncode:
            raise PageRuntimeError("runner_firewall_unavailable")
        result = _docker(
            "run",
            "-i",
            "--name",
            self.setup_name,
            *labels,
            f"--network=container:{self.name}",
            "--user=0:0",
            "--cap-drop=ALL",
            "--cap-add=NET_ADMIN",
            "--read-only",
            "--security-opt=no-new-privileges",
            "--log-driver=none",
            "--memory=64m",
            "--pids-limit=16",
            "--entrypoint=/usr/sbin/nft",
            firewall,
            "-f",
            "-",
            input=_firewall_rules(gateway),
        )
        if result.returncode:
            raise PageRuntimeError("runner_firewall_unavailable")
        _remove_owned("container", self.setup_name, self.runtime.owner, home=self.runtime.home)

    def _cleanup(self) -> None:
        owner, home = self.runtime.owner, self.runtime.home
        _remove_owned("container", self.setup_name, owner, home=home)
        _remove_owned("container", self.name, owner, home=home)
        _remove_owned("network", self.name, owner, home=home)

    async def _run(self) -> None:
        directory = None
        try:
            directory = await asyncio.to_thread(
                tempfile.TemporaryDirectory, prefix="runner-", dir=self.runtime.store.root
            )
            await asyncio.to_thread(self._start, Path(directory.name).resolve())
            if self.stopping:
                return
            # Docker init and PID 1 never inherit the supervisor's attached control pipes.
            self.app = await asyncio.create_subprocess_exec(
                "docker",
                "exec",
                "-i",
                self.name,
                "bun",
                "/run/achilles-supervisor.ts",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
                limit=_FRAME,
            )
            assert self.app.stdout is not None
            if self.stopping:
                return
            async with asyncio.timeout(_START_DEADLINE):
                if await _read_frame(self.app.stdout) != {"v": 1, "kind": "ready"}:
                    raise PageRuntimeError("runner_unavailable")
            await self.runtime._event(
                self.page, "runner_started", revision=self.revision, job=self.key[1]
            )
            self.ready.set()
            deadline = time.monotonic() + _HEARTBEAT_DEADLINE
            while not self.stopping:
                async with asyncio.timeout(max(0, deadline - time.monotonic())):
                    frame = await _read_frame(self.app.stdout)
                if frame == {"v": 1, "kind": "heartbeat"}:
                    deadline = time.monotonic() + _HEARTBEAT_DEADLINE
                elif frame.get("kind") == "result" and self.invocation is not None:
                    self.invocation.accept(frame, time.monotonic())
                    del frame
                elif frame.get("kind") == "capability" and self.invocation is not None:
                    await self._dispatch_capability(self.invocation, frame)
                else:
                    raise PageRuntimeError("runner_unavailable")
        except (
            PageRuntimeError,
            OSError,
            TimeoutError,
            EOFError,
            ValueError,
            TypeError,
            OverflowError,
            RecursionError,
            subprocess.TimeoutExpired,
            asyncio.LimitOverrunError,
        ) as exc:
            if not self.stopping:
                self.error = exc.code if isinstance(exc, PageRuntimeError) else "runner_unavailable"
        finally:
            self.stopping = True
            if self.app is not None:
                self._interrupt()
                assert self.app.stdin is not None
                self.app.stdin.close()
                # Drain the bounded transport so a paused StreamReader can't delay wait().
                assert self.app.stdout is not None
                while await self.app.stdout.read(65536):
                    pass
                await self.app.wait()
            await self._dispose()
            if directory is not None:
                await asyncio.to_thread(directory.cleanup)
            if self.error is not None:
                await self.runtime._event(
                    self.page,
                    "runner_crashed",
                    self.error,
                    self.revision,
                    job=self.key[1],
                    trace_id=self.invocation.trace_id if self.invocation else None,
                )
            self.ready.set()
            if self.invocation is not None and not self.invocation.result.done():
                self.invocation.result.set_result(("runner_unavailable", None))

    async def _dispatch_capability(self, call, frame):
        call.authenticate(frame, time.monotonic())
        if (
            set(frame) != {"v", "kind", "id", "token", "page", "revision", "seq", "operations"}
            or type(frame["seq"]) is not int
            or frame["seq"] != call.capability_calls + 1
            or len(_json(frame["operations"])) > _BODY
        ):
            raise PageRuntimeError("runner_unavailable")
        call.capability_calls += 1
        try:
            if call.capability_calls > 64:
                raise PageDataError("sql_call_limit")
            dispatch = (
                self.runtime.jobs.capability
                if self.runtime.jobs is not None
                else self.runtime.store.data.execute
            )
            result = await asyncio.to_thread(dispatch, call, frame["operations"])
        except PageRuntimeError as exc:
            if exc.code in ("job_lease_lost", "invocation_stopped"):
                raise
            result = {"error": exc.code}
        except PageDataError as exc:
            result = exc.response()
        if not self.stopping:
            self.app.stdin.write(
                _json({"v": 1, "kind": "capability_result", "seq": frame["seq"], "result": result})
                + b"\n"
            )
            await self.app.stdin.drain()

    async def _dispose(self) -> None:
        async with self.dispose_lock:
            if self.cleaned:
                return
            try:
                await asyncio.to_thread(self._cleanup)
            except (PageRuntimeError, OSError, subprocess.TimeoutExpired):
                await self.runtime._event(
                    self.page, "runner_cleanup_failed", revision=self.revision
                )
                return
            self.cleaned = True
            _WARM.release()
            if self.runtime.runners.get(self.key) is self:
                del self.runtime.runners[self.key]

    def _interrupt(self) -> None:
        if self.app is not None:
            with suppress(ProcessLookupError):
                self.app.kill()

    async def close(self) -> None:
        self.stopping = True
        self._interrupt()
        await asyncio.shield(self.task)
        if not self.cleaned:
            await self._dispose()

    async def invoke(
        self,
        name: str,
        payload: bytes,
        timeout: float,
        trace_id: str | None,
        logs: Callable[[str], None] | None,
        job_lease=None,
    ) -> Any:
        await self.ready.wait()
        if self.stopping:
            raise PageRuntimeError(self.error or "runner_unavailable")
        assert self.app is not None and self.app.stdin is not None
        try:
            values = await asyncio.to_thread(
                self.runtime.store.invocation_secrets, self.page, self.revision, name
            )
        except KeyError:
            raise PageRuntimeError("page_not_found") from None
        if job_lease is not None:
            redactor = await asyncio.to_thread(
                self.runtime.store.page_secret_redactor, self.page, values.values()
            )
        else:
            redactor = SecretRedactor(values.values())
        result = asyncio.get_running_loop().create_future()
        call = _Invocation(
            self.page,
            self.revision,
            secrets.token_hex(16),
            secrets.token_hex(32),
            time.monotonic() + timeout + 2,
            result,
            logs,
            trace_id=trace_id,
            redactor=redactor,
            task=asyncio.current_task(),
            sql=self.sql,
            job=job_lease,
            sql_deadline=time.monotonic() + timeout,
        )
        self.invocation = call
        del redactor
        try:
            head = _json(
                {
                    "v": 1,
                    "kind": "invoke",
                    "name": name,
                    "page": self.page,
                    "revision": self.revision,
                    "id": call.id,
                    "token": call.token,
                    "timeout_ms": round(timeout * 1000),
                    **({"secrets": values} if values else {}),
                    **({"trace": trace_id} if trace_id else {}),
                    **({"sql": True} if call.sql else {}),
                    **({"jobs": True} if self.runtime.jobs is not None else {}),
                    **(
                        {
                            "job": {
                                "id": job_lease.row["id"],
                                "name": job_lease.row["name"],
                                "attempt": job_lease.row["attempt"],
                            }
                        }
                        if job_lease
                        else {}
                    ),
                }
            )
            values.clear()
            async with asyncio.timeout_at(call.deadline):
                self.app.stdin.write(head[:-1] + b',"input":' + payload + b"}\n")
                del head
                await self.app.stdin.drain()
                error, value = await result
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.error = "runner_unavailable"
            await self.close()
            if not self.cleaned:
                self.runtime.store.activation.block(self.page)
            raise PageRuntimeError("runner_unavailable") from None
        finally:
            self.invocation = None
            values.clear()
            call.redactor = None
        if error:
            raise PageRuntimeError(error, value)
        return value


def _try_slot(job: bool) -> bool:
    if job and not _JOB.acquire(blocking=False):
        return False
    if _ACTIVE.acquire(blocking=False):
        return True
    if job:
        _JOB.release()
    return False


class PageRuntime:
    """Host-only invocation, with independent per-page route and job lanes."""

    def __init__(self, store: PageStore, bind_host: str | None):
        self.store = store
        self.enabled = _loopback(bind_host)
        self.owner = secrets.token_hex(16)
        self.home = hashlib.sha256(os.fsencode(store.root.resolve())).hexdigest()
        self._startup: asyncio.Task[None] | None = None
        self._reaper: subprocess.Popen | None = None
        self.runners: dict[tuple[str, bool], _Runner] = {}
        self.admitted: set[tuple[str, bool]] = set()
        self.jobs = None
        self.closed = False

    async def _event(
        self,
        page: str,
        summary: str,
        code: str | None = None,
        revision: int | None = None,
        *,
        job: bool = False,
        trace_id: str | None = None,
    ) -> None:
        _LOG.info("page runtime: %s page=%s code=%s", summary, page, code)
        if not await asyncio.to_thread(
            self.store.record_runner_event,
            page,
            revision,
            summary,
            code,
            job=job,
            trace_id=trace_id,
        ):
            _LOG.warning("could not persist page runtime event")

    async def _ensure_started(self) -> None:
        if self.closed:
            raise PageRuntimeError("runner_unavailable")
        if self._startup is None:
            self._startup = asyncio.create_task(asyncio.to_thread(self._begin))
        task = self._startup
        try:
            await asyncio.shield(task)
        except (OSError, ValueError, subprocess.TimeoutExpired, PageRuntimeError) as exc:
            if self._startup is task:
                self._startup = None
            if isinstance(exc, PageRuntimeError):
                raise
            raise PageRuntimeError("runner_unavailable") from None

    def _begin(self) -> None:
        _sweep(self.home)
        if self._reaper is None:
            self._reaper = _start_reaper(self.owner)

    async def _admit(self, key: tuple[str, bool], job: bool) -> _Runner | None:
        deadline = time.monotonic() + _ADMISSION_SECONDS
        while not self.closed:
            current = self.runners.get(key)
            if (
                key not in self.admitted
                and (current is None or not current.busy)
                and _try_slot(job)
            ):
                self.admitted.add(key)
                if current is not None:
                    current.busy = True
                return current
            if job or time.monotonic() >= deadline:
                raise PageRuntimeError("runtime_busy")
            await asyncio.sleep(0.05)
        raise PageRuntimeError("runner_unavailable")

    async def _resolve_runner(self, key, current: _Runner | None, pinned=None) -> _Runner:
        page_id, job = key
        page = await asyncio.to_thread(self.store.page, page_id)
        if page is None or page["id"] != page_id or page["archived_at"] is not None:
            raise PageRuntimeError("page_not_found")
        active = page["active_code_revision"]
        revision = pinned if pinned is not None else active
        if pinned is not None and pinned != active:
            code = await asyncio.to_thread(self.store.page_code, page_id, revision=pinned)
            if code and "sql" in page_manifest(code).get("capabilities", []):
                raise PageRuntimeError("revision_schema_stale")
        if not revision:
            raise PageRuntimeError("artifact_unavailable")
        if current is not None and (current.stopping or current.revision != revision):
            await current.close()
            if not current.cleaned:
                raise PageRuntimeError("runner_unavailable")
            current = None
        if self.closed:
            raise PageRuntimeError("runner_unavailable")
        if current is not None:
            return current

        await self._ensure_started()
        if self.closed:
            raise PageRuntimeError("runner_unavailable")
        if not _WARM.acquire(blocking=False):
            idle = min(
                (r for r in self.runners.values() if not r.busy),
                key=lambda r: r.idle_since,
                default=None,
            )
            if idle is None:
                raise PageRuntimeError("runtime_busy")
            idle.busy = True
            try:
                await idle.close()
            finally:
                idle.busy = False
            if self.closed or not _WARM.acquire(blocking=False):
                raise PageRuntimeError("runtime_busy")
        runner = self.runners[key] = _Runner(self, page_id, revision, job)
        return runner

    async def invoke(
        self,
        page_id: str,
        export: str,
        payload: Any,
        *,
        timeout: float = 30,
        claim_job: Callable[[], Awaitable[bool]] | None = None,
    ) -> Any:
        """Invoke the active export. A job is claimed only after securing dispatch capacity."""
        try:
            return await self.store.activation.run(
                page_id,
                lambda: self.invoke_admitted(
                    page_id, export, payload, timeout=timeout, claim_job=claim_job
                ),
            )
        except ActivationError as exc:
            raise PageRuntimeError(str(exc)) from None

    async def invoke_admitted(
        self,
        page_id: str,
        export: str,
        payload: Any,
        *,
        timeout: float = 30,
        claim_job: Callable[[], Awaitable[bool]] | None = None,
        trace_id: str | None = None,
        logs: Callable[[str], None] | None = None,
        job_lease=None,
    ) -> Any:
        """Dispatch inside the gate's registered task (also used for route resolution)."""
        if not re.fullmatch(r"[a-z0-9_-]{1,64}", page_id):
            raise PageRuntimeError("page_not_found")
        if not self.enabled:
            await self._event(page_id, "runner_refused", "runtime_bind_unsafe")
            raise PageRuntimeError("runtime_bind_unsafe")
        if self.closed:
            raise PageRuntimeError("runner_unavailable")
        if not re.fullmatch(
            r"[A-Za-z_$][\w$]{0,127}", export, re.ASCII
        ) or not 0.001 <= timeout <= (900 if job_lease else 30):
            raise PageRuntimeError("invalid_invocation")
        job = claim_job is not None or job_lease is not None
        key = (page_id, job_lease is not None)
        runner = await self._admit(key, job)
        try:
            try:
                wire = _json(payload)
            except (ValueError, TypeError, RecursionError):
                raise PageRuntimeError("invalid_invocation") from None
            if len(wire) > _BODY:
                raise PageRuntimeError("request_too_large")
            if job_lease is not None:
                if not await job_lease.claim():
                    raise PageRuntimeError("job_not_claimed")
                wire = job_lease.row["input"].encode()
            runner = await self._resolve_runner(
                key, runner, job_lease.row["pinned_revision"] if job_lease else None
            )
            if claim_job is not None and job_lease is None:
                await runner.ready.wait()
                if runner.stopping:
                    raise PageRuntimeError(runner.error or "runner_unavailable")
                if not await claim_job():
                    raise PageRuntimeError("job_not_claimed")
            if job_lease is not None:
                await runner.ready.wait()
                if not await asyncio.to_thread(job_lease.check, False):
                    raise PageRuntimeError("job_lease_lost")
                timeout = job_lease.deadline - time.monotonic()
                if timeout < 0.001:
                    raise PageRuntimeError("handler_timeout")
            return await runner.invoke(export, wire, timeout, trace_id, logs, job_lease)
        except asyncio.CancelledError:
            if runner is not None:
                await runner.close()
                if not runner.cleaned:
                    self.store.activation.block(page_id)
            raise
        finally:
            if runner is not None:
                if job_lease is not None and runner.stopping and not runner.cleaned:
                    job_lease.cleanup_ok = False
                    self.store.activation.block(page_id)
                runner.idle_since = time.monotonic()
                runner.busy = False
            self.admitted.remove(key)
            _ACTIVE.release()
            if job:
                _JOB.release()

    async def aclose(self) -> None:
        self.closed = True
        await asyncio.gather(*(runner.close() for runner in list(self.runners.values())))
        startup, self._startup = self._startup, None
        if startup is not None:
            with suppress(OSError, ValueError, subprocess.TimeoutExpired, PageRuntimeError):
                await asyncio.shield(startup)
        if self._reaper is not None:
            self._reaper.stdin.close()
            with suppress(subprocess.TimeoutExpired):
                await asyncio.to_thread(self._reaper.wait, 30)
