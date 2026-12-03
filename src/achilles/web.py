from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import logging
import os
import re
import secrets
import shlex
from contextlib import asynccontextmanager
from html import escape
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import anyio
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import ClientDisconnect
from starlette.responses import FileResponse, HTMLResponse, JSONResponse, Response
from starlette.routing import Mount, Route, WebSocketRoute

from .hosted_identity import HostedIdentityGate
from .mcp_server import build_mcp
from .page_build import PageBuildError
from .page_jobs import PageJobs
from .page_routes import call_page_route, route_error
from .page_runtime import PageRuntime, PageRuntimeError
from .page_secrets import InvalidSecret
from .page_subprocesses import recover_page_subprocesses
from .page_webhooks import TOKEN_PREFIX, PageWebhooks
from .pages import (
    CHAT_PURPOSES,
    INSTRUCTIONS_MAX_BYTES,
    ChatChanged,
    InstructionsRefused,
    PageStore,
    PageStoreError,
    RecordExists,
)
from .project_migration import RUN_CAP, SESSION_ID, MigrationRefused, prepare
from .readme import first_paragraph, normal_absolute
from .records import VersionConflict, call_record
from .render_page import render_dependencies_present
from .validation import ValidationError, error_document

log = logging.getLogger(__name__)

MAX_JSON_BODY = 1024 * 1024  # page bridge writes and shell requests are small JSON objects
EMPTY_PAGE = "this page has no compiled revision. ask the agent in page chat to build it."


def _home() -> Path:
    return Path(os.environ.get("ACHILLES_HOME", Path.home() / ".local/share/achilles"))


def approval_mode() -> str:
    value = os.environ.get("ACHILLES_APPROVAL", "allow")
    if value not in {"allow", "ask"}:
        raise ValueError("ACHILLES_APPROVAL must be allow or ask")
    return value


def _database():
    """compatibility entry point used by the real-zeta fixture seeder."""
    return PageStore(_home())._connect()


def _loopback(value: str) -> bool:
    return urlparse(value).hostname in {"127.0.0.1", "localhost", "::1"}


def _same_origin(request) -> bool:
    peer = request.client.host if request.client else ""
    host = request.headers.get("host", "")
    origin = request.headers.get("origin") or f"{request.url.scheme}://{host}"
    return (
        _loopback(f"http://{peer}")
        and _loopback(f"http://{host}")
        and origin == f"{request.url.scheme}://{host}"
        and request.headers.get("sec-fetch-site") in (None, "same-origin")
    )


def _script_request(request) -> bool:
    # a browser always sends Sec-Fetch-Dest; script tags pass, fetch() reads from other sites do not
    return request.headers.get("sec-fetch-dest") in (None, "script")


def _require_shell(request) -> None:
    # only a wrong token answers "shell request required": the browser reads a new one (shell.ts)
    if not _same_origin(request):
        raise HTTPException(403, "same-origin request required")
    supplied = request.headers.get("x-achilles-shell", "").encode()
    expected = request.app.state.shell_token.encode()
    if not secrets.compare_digest(supplied, expected):
        raise HTTPException(403, "shell request required")


def _chat_cursor(updated_at: str, session_id: str) -> str:
    payload = json.dumps([updated_at, session_id], separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(payload).decode().rstrip("=")


def _page_cursor(created_at: str, page_id: str) -> str:
    payload = json.dumps([created_at, page_id], separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(payload).decode().rstrip("=")


def _parse_page_cursor(cursor: str | None) -> tuple[str, str] | None:
    if cursor is None:
        return None
    try:
        payload = base64.b64decode(cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True)
        value = json.loads(payload)
    except (binascii.Error, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("invalid cursor") from exc
    if (
        not isinstance(value, list)
        or len(value) != 2
        or not all(isinstance(item, str) and item for item in value)
    ):
        raise ValueError("invalid cursor")
    return value[0], value[1]


def _parse_chat_cursor(cursor: str | None) -> tuple[str, str] | None:
    if cursor is None:
        return None
    try:
        payload = base64.b64decode(cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True)
        value = json.loads(payload)
    except (binascii.Error, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("invalid cursor") from exc
    if (
        not isinstance(value, list)
        or len(value) != 2
        or not all(isinstance(item, str) and item for item in value)
    ):
        raise ValueError("invalid cursor")
    return value[0], value[1]


def _start_command(request, attached: str | None, origin: str) -> str:
    """The command that starts the zeta serve this achilles reads, for the zeta-down screen."""
    if attached is not None and Path(attached).resolve() == (_home() / "run/serve.json").resolve():
        port = request.url.port
        return "make dev" if port in (None, 5191) else f"make dev PORT={port}"
    # no attached file: zeta's default discovery ($ZETA_HOME/run/serve.ws.json) is the one read here
    discovery = "" if attached is None else f" --ws-discovery {shlex.quote(attached)}"
    # zeta selects its launch project at startup, before the browser can register it.
    pages = shlex.quote(str((_home() / "pages").resolve()))
    return (
        f'zeta project init {pages} --name "achilles pages" --scope directory && '
        f"zeta serve --ws 0{discovery} --ws-origin {shlex.quote(origin)} --cwd {pages}"
    )


def _discovery(request):
    attached = os.environ.get("ACHILLES_ZETA_DISCOVERY")
    path = Path(
        attached or Path(os.environ.get("ZETA_HOME", Path.home() / ".zeta")) / "run/serve.ws.json"
    )
    origin = (
        request.headers.get("origin") or f"{request.url.scheme}://{request.headers.get('host', '')}"
    )
    try:
        document = json.loads(path.read_text())
        if not isinstance(document, dict):
            raise ValueError
        port = document["port"]
        if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
            raise ValueError
        os.kill(int(document["pid"]), 0)
        _require_shell(request)
        if origin not in document.get("origins", []):
            raise HTTPException(403, "origin is not allowed")
        return JSONResponse(
            {
                "url": f"ws://127.0.0.1:{port}",
                **{key: document[key] for key in ("controller_token", "observer_token", "origins")},
                # every page workspace sits below it; the page registers it as one zeta project
                "pages_root": str((_home() / "pages").resolve()),
            },
            headers={"cache-control": "no-store"},
        )
    except HTTPException:
        raise
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError):
        return JSONResponse(
            {
                "detail": "zeta serve is not available",
                "start": _start_command(request, attached, origin),
            },
            status_code=503,
            headers={"cache-control": "no-store"},
        )


# failed chat ids kept in memory per process; the oldest reports drop first
FAILED_CAP = 200


async def _project_migration(request):
    """Back up and name the old page chats the browser moves into the pages zeta project."""
    _require_shell(request)
    try:
        body = await request.json()
        project_id, reported = body.get("project_id"), body.get("failed", [])
    except (ValueError, AttributeError) as exc:
        raise HTTPException(400, "body must be a JSON object with project_id") from exc
    # chats the browser could not move: tried last from now on, in memory for this server process
    failed = request.app.state.migration_failed  # insertion-ordered: oldest report first
    if isinstance(reported, list):
        for i in reported[:RUN_CAP]:
            if isinstance(i, str) and SESSION_ID.fullmatch(i):
                failed.pop(i, None)
                failed[i] = None
        for oldest in list(failed)[: max(0, len(failed) - FAILED_CAP)]:
            del failed[oldest]
    # set only by the launcher that started zeta serve with this home; never guessed
    zeta_home = os.environ.get("ACHILLES_ZETA_HOME")
    home = Path(zeta_home).resolve() if zeta_home else None
    try:
        store = request.app.state.store  # this handler lives outside create_app
        ids = store.chat_session_ids
        result = await anyio.to_thread.run_sync(
            prepare, store.root, home, project_id, ids, frozenset(failed)
        )
    except MigrationRefused as exc:  # nothing moves without a full backup
        result = {"refused": str(exc)}
    except OSError as exc:  # the browser gets the reason, never the local path
        log.warning("old chats stay outside zeta project %s", project_id, exc_info=True)
        result = {"refused": exc.strerror or type(exc).__name__}
    return JSONResponse(result, headers={"cache-control": "no-store"})


async def _project_readme(request):
    """The first paragraph of a project folder's README, or null. The shell already holds zeta's
    controller token, which can run tools, so reading one README is no new power."""
    _require_shell(request)
    path = request.query_params.get("path", "")
    if not normal_absolute(path):  # never echo the path
        raise HTTPException(400, "path must be an absolute, normalized folder path")
    readme = await anyio.to_thread.run_sync(first_paragraph, path)
    return JSONResponse({"readme": readme}, headers={"cache-control": "no-store"})


class PageAuthMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, store: PageStore, webhooks: PageWebhooks):
        super().__init__(app)
        self.store = store
        self.webhooks = webhooks

    async def dispatch(self, request, call_next):
        path = request.scope["path"]
        # dns rebinding: another site's name resolved to 127.0.0.1 sends its own Host
        if path.startswith("/api") and not _loopback(f"http://{request.headers.get('host', '')}"):
            if re.fullmatch(r"/api/pages/[^/]+/route", path):
                return JSONResponse(
                    route_error("forbidden", secrets.token_hex(16)), status_code=403
                )
            return JSONResponse({"error": "loopback host required"}, status_code=403)
        authorization = request.headers.get("authorization", "")
        # Own the entire ingress namespace; no paths or methods fall through to the shell.
        if path == "/api/hooks" or path.startswith("/api/hooks/"):
            return await self.webhook_ingress(request, path.removeprefix("/api/hooks/"))
        if authorization.startswith("Bearer " + TOKEN_PREFIX):
            return JSONResponse({"error": "forbidden"}, status_code=403)
        if path.startswith("/mcp"):
            if not request.client or not _loopback(f"http://{request.client.host}"):
                return JSONResponse({"error": "loopback required"}, status_code=403)
            value = request.headers.get("authorization", "")
            if not value.startswith("Bearer "):
                return JSONResponse({"error": "missing bearer"}, status_code=401)
            page = await anyio.to_thread.run_sync(self.store.authenticate, value[7:])
            if page is None:
                return JSONResponse({"error": "invalid bearer"}, status_code=401)
            request.scope.setdefault("state", {})["page"] = page
            request.scope["state"]["token"] = value[7:]
        return await call_next(request)

    async def webhook_ingress(self, request, public_id):
        def fail(code, status, **headers):
            return JSONResponse(
                {"error": code},
                status_code=status,
                headers={"Cache-Control": "no-store", **headers},
            )

        if not self.webhooks.jobs.runtime.enabled:
            return fail("webhook_unavailable", 404)
        if request.method != "POST":
            return fail("method_not_allowed", 405, Allow="POST")
        auth = request.headers.getlist("authorization")
        authorization = auth[0] if len(auth) == 1 else ""
        try:
            await asyncio.to_thread(self.webhooks.authenticate, public_id, authorization)
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > MAX_JSON_BODY:
                    return fail("request_too_large", 413)
                raw.extend(chunk)
            receipt = await asyncio.to_thread(
                self.webhooks.deliver, public_id, authorization, request.headers, raw
            )
        except PageRuntimeError as exc:
            if exc.code == "webhook_unauthorized":
                return fail(exc.code, 401, **{"WWW-Authenticate": "Bearer"})
            if exc.code in {"invalid_webhook_body", "invalid_delivery_id"}:
                return fail(exc.code, 400)
            if exc.code == "request_too_large":
                return fail(exc.code, 413)
            return fail("webhook_unavailable", 503)
        except ClientDisconnect:
            return fail("invalid_webhook_body", 400)
        return JSONResponse(
            {"receipt_id": receipt}, status_code=202, headers={"cache-control": "no-store"}
        )


def create_app(bind_host: str | None = None) -> PageAuthMiddleware | HostedIdentityGate:
    store = PageStore(_home())
    runtime = PageRuntime(store, bind_host)
    jobs = PageJobs(runtime)
    webhooks = PageWebhooks(jobs)
    shell_token = secrets.token_urlsafe(32)
    gateway = None
    public_origin = os.environ.get("ACHILLES_HOSTED_ORIGIN")
    login = os.environ.get("ACHILLES_HOSTED_LOGIN")
    if public_origin is not None or login is not None:
        from .hosted_zeta import HostedZetaGateway

        discovery = os.environ.get("ACHILLES_ZETA_DISCOVERY", "")
        origin = os.environ.get("ACHILLES_HOSTED_ZETA_ORIGIN", "")
        if bind_host not in (None, "127.0.0.1"):
            raise RuntimeError("hosted app must bind to 127.0.0.1")
        if not Path(discovery).is_absolute() or not origin:
            raise RuntimeError("hosted Zeta configuration invalid")
        gateway = HostedZetaGateway(
            Path(discovery), store.root, store.root / "pages", origin, store.ensure_hosted_chat
        )

    async def hosted_discovery(request):
        return JSONResponse(
            {"error": "not found"}, status_code=404, headers={"cache-control": "no-store"}
        )

    async def ready(request):
        status = gateway.status()
        cleanup, pages = request.app.state.hosted_pages
        return JSONResponse(
            {
                "ready": status.ready,
                "zeta": "connected" if status.connected else "unavailable",
                "fixed_session": "attached" if status.attached else "unavailable",
                "interaction": "supported" if status.interaction else "unavailable",
                "relay": status.relay,
                "identity": "configured",
                "page_build_cleanup": cleanup,
                "pages": pages,
            },
            status_code=200 if status.ready else 503,
            headers={"cache-control": "no-store"},
        )

    async def page(request):
        key = request.path_params["route"]
        row = await anyio.to_thread.run_sync(store.page, key if key.startswith("/") else f"/{key}")
        if row is None:
            row = await anyio.to_thread.run_sync(store.page, key)
        if row is None:
            raise HTTPException(404, "page not found")
        code = await anyio.to_thread.run_sync(store.page_code, row["id"])
        failing = await anyio.to_thread.run_sync(store.failing_jobs, row["id"])
        # create_page always builds code: only home or a migrated block page lacks it
        unsupported = EMPTY_PAGE if not code and row["id"] != "home" else None
        old_layout = (
            str(store.block_model_backup)
            if unsupported and store.block_model_backup.exists()
            else None
        )
        if old_layout:
            unsupported += f" the old layout of this page is saved in {old_layout}"
        return JSONResponse(
            {
                key: row[key]
                for key in (
                    "id",
                    "route",
                    "title",
                    "zeta_session_id",
                    "archived_at",
                )
            }
            | {
                "approval_mode": "ask" if gateway is not None else approval_mode(),
                "failing_jobs": failing,
            }
            | {
                "workspace": str(store.root / "pages" / row["id"] / "workspace"),
                "create_mode": bool(row["create_mode"]),
                "code": code,
                "unsupported_format": unsupported,
                "old_layout_path": old_layout,
            }
        )

    async def page_frame(request):
        if request.headers.get("sec-fetch-dest") not in (None, "iframe"):
            raise HTTPException(403, "the frame loads only in an iframe")
        row = await anyio.to_thread.run_sync(store.page, request.path_params["id"])
        if row is None:
            raise HTTPException(404, "page not found")
        code = await anyio.to_thread.run_sync(store.page_code, row["id"])
        if not code:
            raise HTTPException(404, "page has no compiled revision")
        # the frame tells its host, which shows its own notice; the text is for a frame opened alone
        notice = {
            "pageId": row["id"],
            "revision": code["version"],
            "frameError": "missing_artifact",
        }
        missing = HTMLResponse(
            "<!doctype html><meta charset='utf-8'>"
            f"<script>parent.postMessage({json.dumps(notice)},'*')</script>page artifact not found",
            status_code=404,
            headers={
                "content-security-policy": (
                    "default-src 'none'; script-src 'unsafe-inline'; "
                    "frame-ancestors 'self'; sandbox allow-scripts"
                ),
                "cache-control": "no-store",
            },
        )
        # the sandboxed frame's own reloads and form posts are cross-site; only achilles rebuilds
        if request.headers.get("sec-fetch-site") not in (None, "same-origin"):
            if not (store.root / "bundles" / f"{code['digest']}.js").is_file():
                return missing
        else:
            try:
                await anyio.to_thread.run_sync(store.rebuild_artifact, row["id"])
            except PageBuildError:
                return missing
        html = (
            "<!doctype html><meta charset='utf-8'>"
            # no body margin, so the page fills its frame; the canvas stays the light default
            "<style>html,body{margin:0}</style><div id='root'></div>"
            f"<script crossorigin='anonymous' src='/api/pages/{row['id']}/"
            f"frame-bootstrap.js?revision={code['version']}'></script>"
            f"<script crossorigin='anonymous' type='module' src='/api/pages/{row['id']}/"
            f"artifact/{code['digest']}'></script>"
        )
        return HTMLResponse(
            html,
            headers={
                "content-security-policy": (
                    "default-src 'self' https:; script-src 'self' https:; "
                    "style-src 'self' https: 'unsafe-inline'; "
                    "img-src 'self' https: data: blob:; font-src 'self' https: data: blob:; "
                    "connect-src https: http:; frame-ancestors 'self'; "
                    "sandbox allow-scripts allow-forms allow-downloads allow-modals"
                ),
                "cache-control": "no-store",
                "x-achilles-revision": str(code["version"]),
            },
        )

    async def frame_bootstrap(request):
        if not _script_request(request):
            raise HTTPException(403, "load this script with a script tag")
        row = await anyio.to_thread.run_sync(store.page, request.path_params["id"])
        code = await anyio.to_thread.run_sync(store.page_code, row["id"]) if row else None
        if not code or request.query_params.get("revision") != str(code["version"]):
            raise HTTPException(404, "page revision not found")
        identity = json.dumps({"pageId": row["id"], "revision": code["version"]})
        script = f"""const identity={identity};
const pending=new Map();let request=0;
function bridge(message){{return new Promise((resolve,reject)=>{{
 const requestId=String(++request);pending.set(requestId,{{resolve,reject}});
 parent.postMessage({{...identity,requestId,...message}},'*');
}})}}
const call=(method,collection,document,id)=>bridge({{method,collection,document,id}});
const listeners=new Set();let cursor=null,polling=false,stopped=false;
function pull(){{return new Promise((resolve,reject)=>{{
 const {{port1,port2}}=new MessageChannel();
 const timeout=setTimeout(()=>{{port1.close();reject("retry");}},12000);
 port1.onmessage=({{data}})=>{{
  clearTimeout(timeout);port1.close();
  data.ok?resolve(data.result):reject(data.result);
 }};
 parent.postMessage({{...identity,eventsAfter:cursor}},location.origin,[port2]);
}});}}
async function poll(){{
 if(polling||stopped)return;polling=true;
 while(listeners.size){{
  let batch;
  try{{batch=await pull();}}
  catch(error){{
   if(error==="stop"){{stopped=true;break;}}
   await new Promise(resolve=>setTimeout(resolve,1000));continue;
  }}
  if(!listeners.size)break;
  // The next pull acknowledges this batch. No message queue builds behind a slow listener.
  for(const item of batch.events){{
   if(item.page_id!==identity.pageId)continue;
   for(const listener of [...listeners]){{
    if(listeners.has(listener))try{{await listener(item);}}catch(error){{console.error(error);}}
   }}
  }}
  cursor=batch.cursor;
 }}
 polling=false;
}}
window.achilles={{events:{{subscribe(listener){{
 if(typeof listener!=="function")throw new TypeError("listener must be a function");
 const callback=item=>listener(item);listeners.add(callback);void poll();
 return ()=>listeners.delete(callback);
}}}},server:{{request:(path,{{method="GET",query,headers,body}}={{}})=>
 bridge({{serverRequest:{{path,method,query,headers,body}}}}),enqueueJob:(name,input=null,{{idempotencyKey}}={{}})=>
 bridge({{jobRequest:{{name,input,idempotency_key:idempotencyKey}}}})}},records:{{list:(collection)=>call('list',collection),insert:(collection,document)=>call('insert',collection,document),
 update:(collection,id,document)=>call('update',collection,document,String(id)),delete:(collection,id)=>call('delete',collection,undefined,String(id))}}}};
addEventListener('message',event=>{{if(event.source!==parent||event.origin!==location.origin)return;
 const item=pending.get(event.data?.requestId);if(!item)return;pending.delete(event.data.requestId);
 event.data.ok?item.resolve(event.data.result):item.reject(event.data.result);
}});
addEventListener('error',event=>parent.postMessage({{...identity,runtimeError:String(event.message),line:event.lineno,column:event.colno}},'*'));
addEventListener('unhandledrejection',event=>parent.postMessage({{...identity,runtimeError:String(event.reason?.detail??event.reason)}},'*'));
"""
        return Response(
            script,
            media_type="text/javascript",
            headers={
                # the sandboxed frame has the opaque origin "null"; no real site reads or runs it
                "access-control-allow-origin": "null",
                "cross-origin-resource-policy": "same-origin",
                "cache-control": "no-store",
            },
        )

    async def page_artifact(request):
        if not _script_request(request):
            raise HTTPException(403, "load this script with a script tag")
        row = await anyio.to_thread.run_sync(store.page, request.path_params["id"])
        if row is None:
            raise HTTPException(404, "page not found")
        code = await anyio.to_thread.run_sync(store.page_code, row["id"])
        if not code or code["digest"] != request.path_params["digest"]:
            raise HTTPException(404, "artifact not found")
        bundle = store.root / "bundles" / f"{code['digest']}.js"
        # a plain body: FileResponse adds etag and last-modified, which no-store makes dead
        return Response(
            await anyio.to_thread.run_sync(bundle.read_bytes),
            media_type="text/javascript",
            headers={
                # the sandboxed frame has the opaque origin "null"; no real site reads or runs it
                "access-control-allow-origin": "null",
                "cross-origin-resource-policy": "same-origin",
                # a cached copy would answer a top-level visit without the Sec-Fetch-Dest check
                "cache-control": "no-store",
            },
        )

    async def page_events(request):
        _require_shell(request)
        revision = request.query_params.get("revision")
        if revision is not None and not re.fullmatch(r"[0-9]{1,18}", revision):
            raise HTTPException(400, "invalid revision")
        try:
            timeline = await anyio.to_thread.run_sync(
                store.page_events, request.path_params["id"], int(revision) if revision else None
            )
        except KeyError as exc:
            raise HTTPException(404, "page not found") from exc
        timeline["jobs"] = await asyncio.to_thread(
            jobs.list, request.path_params["id"], health=True
        )
        timeline["schedules"] = await asyncio.to_thread(
            jobs.list_schedules, request.path_params["id"]
        )
        timeline["webhooks"] = await asyncio.to_thread(webhooks.list, request.path_params["id"])
        return JSONResponse(timeline, headers={"cache-control": "no-store"})

    async def configure_webhook(request):
        _require_shell(request)
        params = request.path_params
        if params["action"] not in {"rotate", "revoke"}:
            raise HTTPException(404, "webhook action not found")
        try:
            result = await asyncio.to_thread(
                webhooks.configure, params["id"], params["name"], params["action"]
            )
        except PageRuntimeError as exc:
            status = 503 if exc.code == "webhook_unavailable" else 404
            raise HTTPException(status, exc.code) from None
        return JSONResponse(result, headers={"cache-control": "no-store"})

    async def retry_job(request):
        _require_shell(request)
        try:
            result = await asyncio.to_thread(
                jobs.retry, request.path_params["id"], request.path_params["job"]
            )
        except PageRuntimeError as exc:
            raise HTTPException(409 if exc.code == "job_not_failed" else 404, exc.code) from None
        return JSONResponse(result, headers={"cache-control": "no-store"})

    async def page_secrets(request):
        _require_shell(request)
        page_id = request.path_params["id"]
        try:
            if request.method in ("GET", "HEAD"):
                result = await anyio.to_thread.run_sync(store.page_secret_status, page_id)
            else:
                name = request.path_params["name"]
                revoke = request.method == "DELETE"
                value = None
                if not revoke:
                    body = await json_object(request)
                    if set(body) != {"value"}:
                        raise InvalidSecret
                    value = body["value"]
                result = await anyio.to_thread.run_sync(
                    lambda: store.change_page_secret(page_id, name, value=value, revoke=revoke)
                )
        except KeyError:
            raise HTTPException(404, "page not found") from None
        except InvalidSecret:
            raise HTTPException(
                400, "use a declared uppercase name and a value up to 4096 UTF-8 bytes"
            ) from None
        except (PageStoreError, OSError):
            raise HTTPException(503, "could not update page secrets") from None
        return JSONResponse(result, headers={"cache-control": "no-store"})

    async def runtime_error(request):
        page_id = await require_page_bearer(request)
        body = await json_object(request)
        revision = body.get("revision")
        if isinstance(revision, bool) or not isinstance(revision, int):
            raise HTTPException(400, "revision must be an integer")

        def coordinate(name):
            value = body.get(name)
            return value if type(value) is int and 0 < value <= 99_999_999 else None

        # The iframe does not get this credential; also reject an accidental echo in a report.
        error = str(body.get("error", "runtime error")).replace(
            request.headers["authorization"][7:], "[redacted]"
        )
        error = await anyio.to_thread.run_sync(
            store.set_runtime_error,
            page_id,
            revision,
            error,
            coordinate("line"),
            coordinate("column"),
        )
        return JSONResponse({"ok": True, "error": error})

    async def credential(request):
        _require_shell(request)
        row = await anyio.to_thread.run_sync(store.page, request.path_params["id"])
        if row is None:
            raise HTTPException(404, "page not found")
        token = await anyio.to_thread.run_sync(store.ensure_credential, row["id"])
        return JSONResponse({"credential": token}, headers={"cache-control": "no-store"})

    async def session(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        body = await json_object(request)
        expected, session_id = body.get("expected_session_id"), body.get("session_id")
        if expected is not None and not isinstance(expected, str):
            raise HTTPException(400, "invalid expected session")
        if not isinstance(session_id, str) or not session_id:
            raise HTTPException(400, "invalid session")
        page_id = request.path_params["id"]
        try:
            saved, actual = await anyio.to_thread.run_sync(
                store.save_session, page_id, expected, session_id
            )
        except KeyError as exc:
            raise HTTPException(404, "page not found") from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        if not saved:
            return JSONResponse({"session_id": actual}, status_code=409)
        return JSONResponse({"session_id": actual})

    async def pages(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        try:
            limit = int(request.query_params.get("limit", "200"))
        except ValueError as exc:
            raise HTTPException(400, "limit must be an integer") from exc
        if not 1 <= limit <= 200:
            raise HTTPException(400, "limit must be between 1 and 200")
        archived = request.query_params.get("archived", "0")
        if archived not in ("0", "1"):
            raise HTTPException(400, "archived must be 0 or 1")
        try:
            rows, cursor = await anyio.to_thread.run_sync(
                store.pages,
                limit,
                _parse_page_cursor(request.query_params.get("before")),
                archived == "1",
                request.query_params.get("q"),
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        return JSONResponse(
            {"pages": rows, "next": _page_cursor(*cursor) if cursor is not None else None}
        )

    async def patch_page(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        body = await json_object(request)
        if not body or not set(body) <= {"title", "archived"}:
            raise HTTPException(400, "provide only title or archived")
        title = body.get("title")
        if "title" in body:
            if not isinstance(title, str) or not title.strip():
                raise HTTPException(400, "title must be a non-blank string")
            if len(title) > 200:
                raise HTTPException(400, "title must be at most 200 characters")
            title = _text(title.strip())
        archived = body.get("archived")
        if "archived" in body and not isinstance(archived, bool):
            raise HTTPException(400, "archived must be a boolean")
        try:
            row = await anyio.to_thread.run_sync(
                store.update_page, request.path_params["id"], title, archived
            )
        except KeyError as exc:
            raise HTTPException(404, "page not found") from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        return JSONResponse({key: row[key] for key in ("id", "route", "title", "archived_at")})

    async def instructions(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        page_id = request.path_params["id"]
        if request.method == "GET":
            action = (store.instructions, page_id)
        else:
            body = await json_object(request)
            text, base = body.get("text"), body.get("base")
            if (
                set(body) != {"text", "base"}
                or not isinstance(text, str)
                or not isinstance(base, str | None)
            ):
                raise HTTPException(400, "provide text, a string, and base, the etag you loaded")
            try:
                size = len(text.encode())
            except UnicodeEncodeError as exc:  # a lone surrogate such as "\ud800"
                raise HTTPException(400, "text must be UTF-8") from exc
            if size > INSTRUCTIONS_MAX_BYTES:
                raise HTTPException(413, f"text must be at most {INSTRUCTIONS_MAX_BYTES} bytes")
            action = (store.save_instructions, page_id, text, base)
        try:
            result = await anyio.to_thread.run_sync(*action)
        except KeyError as exc:
            raise HTTPException(404, "page not found") from exc
        except InstructionsRefused as exc:
            raise HTTPException(409, str(exc)) from exc
        return JSONResponse(result, headers={"cache-control": "no-store"})

    async def chats(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        try:
            limit = int(request.query_params.get("limit", "50"))
        except ValueError as exc:
            raise HTTPException(400, "limit must be an integer") from exc
        if not 1 <= limit <= 200:
            raise HTTPException(400, "limit must be between 1 and 200")
        archived = request.query_params.get("archived", "0")
        if archived not in ("0", "1"):
            raise HTTPException(400, "archived must be 0 or 1")
        try:
            rows = await anyio.to_thread.run_sync(
                store.chats,
                limit,
                _parse_chat_cursor(request.query_params.get("before")),
                request.query_params.get("q"),
                request.query_params.get("include"),
                request.query_params.get("page"),
                request.query_params.get("pane") == "1",
                archived == "1",
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        has_more = len(rows) > limit
        rows = rows[:limit]
        next_cursor = (
            _chat_cursor(rows[-1]["updated_at"], rows[-1]["session_id"]) if has_more else None
        )
        approval_count = await anyio.to_thread.run_sync(store.approval_count)
        result = {"chats": rows, "next": next_cursor, "approval_count": approval_count}
        page = request.query_params.get("page")
        if page is not None:
            result["made_from"] = await anyio.to_thread.run_sync(store.page_creator, page)
        return JSONResponse(result)

    async def unsent_chats(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        ids = await anyio.to_thread.run_sync(store.unsent_chat_ids)
        return JSONResponse({"session_ids": ids})

    async def register_chat(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        body = await json_object(request)
        session_id = body.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            raise HTTPException(400, "session_id must be a non-empty string")
        if gateway is not None and session_id == gateway.fixed_session_id:
            raise HTTPException(409, "hosted chat is already registered")
        purpose = body.get("purpose", "chat")
        if purpose not in CHAT_PURPOSES:
            raise HTTPException(400, "purpose must be chat or page_build")
        from_pane = body.get("from_pane", False)
        if not isinstance(from_pane, bool):
            raise HTTPException(400, "from_pane must be a boolean")
        try:
            row = await anyio.to_thread.run_sync(
                store.register_chat, request.path_params["id"], session_id, purpose, from_pane
            )
        except KeyError as exc:
            raise HTTPException(404, "page not found") from exc
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        return JSONResponse(row)

    async def patch_chat(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        body = _validated_chat_changes(await json_object(request))
        expected = (
            (body.pop("expected_last_state"), body.pop("expected_state_version"))
            if "expected_state_version" in body
            else None
        )
        try:
            row = await anyio.to_thread.run_sync(
                store.update_chat, request.path_params["session_id"], body, expected
            )
        except KeyError as exc:
            raise HTTPException(404, "chat not found") from exc
        except ChatChanged:
            # an expected race (the holder wrote first), not an error: answer the row as it is now
            row = await anyio.to_thread.run_sync(store.chat, request.path_params["session_id"])
        return JSONResponse(row)

    async def page_tools(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        page_id = request.path_params["id"]
        if await anyio.to_thread.run_sync(store.page, page_id) is None:
            raise HTTPException(404, "page not found")
        token = request.headers.get("authorization", "")
        if not token.startswith("Bearer "):
            raise HTTPException(403, "forbidden")
        principal = await anyio.to_thread.run_sync(store.authenticate, token[7:])
        if principal is None or principal["id"] != page_id:
            raise HTTPException(403, "forbidden")
        tools = await anyio.to_thread.run_sync(store.page_tools, page_id)
        return JSONResponse(
            {
                "tools": [
                    {
                        "name": tool["name"],
                        "description": tool["description"],
                        "operation": tool["implementation"]["operation"],
                        "collection": tool["implementation"]["collection"],
                        "input_schema": tool["input_schema"],
                        "data_schema": tool["implementation"]["data_schema"],
                        "version": tool["version"],
                        "needs_record_id": tool["implementation"]["operation"] in {"get", "update"},
                        "needs_version": True,
                    }
                    for tool in tools
                ]
            }
        )

    async def invoke_tool(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        page_id = request.path_params["id"]
        if await anyio.to_thread.run_sync(store.page, page_id) is None:
            raise HTTPException(404, "page not found")
        token = request.headers.get("authorization", "")
        if not token.startswith("Bearer "):
            raise HTTPException(403, "forbidden")
        principal = await anyio.to_thread.run_sync(store.authenticate, token[7:])
        if principal is None or principal["id"] != page_id:
            raise HTTPException(403, "forbidden")
        try:
            body = await capped_json(request)
        except ValueError:  # bad JSON, or a body that is not UTF-8
            error = ValidationError("", "valid JSON object")
            return JSONResponse({"error": error_document(error)}, status_code=400)
        if not isinstance(body, dict) or set(body) - {"arguments", "version"}:
            error = ValidationError("", "only properties: arguments, version")
            return JSONResponse({"error": error_document(error)}, status_code=400)
        arguments = body.get("arguments", {})
        version = body.get("version")
        if isinstance(version, bool) or not isinstance(version, int):
            error = ValidationError("/version", "type: integer")
            return JSONResponse({"error": error_document(error)}, status_code=400)
        try:
            result = await anyio.to_thread.run_sync(
                call_record,
                store,
                page_id,
                request.path_params["name"],
                arguments,
                version,
                "form",
            )
        except VersionConflict as exc:
            return JSONResponse({"error": error_document(exc)}, status_code=409)
        except PermissionError as exc:
            raise HTTPException(404, "tool not found") from exc
        except ValidationError as exc:
            return JSONResponse({"error": error_document(exc)}, status_code=400)
        except (TypeError, ValueError, KeyError, json.JSONDecodeError) as exc:
            raise HTTPException(400, str(exc)) from exc
        return JSONResponse(result)

    async def page_bearer(request) -> str:
        """The request carries this page's own credential; returns the page id."""
        page_id = request.path_params["id"]
        token = request.headers.get("authorization", "")
        if not token.startswith("Bearer "):
            raise HTTPException(401, "missing bearer")
        principal = await anyio.to_thread.run_sync(store.authenticate, token[7:])
        if principal is None or principal["id"] != page_id or principal["archived_at"] is not None:
            raise HTTPException(403, "forbidden")
        return page_id

    async def require_page_bearer(request) -> str:
        """Same-origin request carrying this page's own credential; returns the page id."""
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        return await page_bearer(request)

    async def page_events_live(request):
        page_id = await require_page_bearer(request)
        revision = request.query_params.get("revision", "")
        if not re.fullmatch(r"[1-9][0-9]{0,17}", revision):
            raise HTTPException(400, "invalid revision")
        credential_hash = hashlib.sha256(request.headers["authorization"][7:].encode()).hexdigest()
        # The batch query is scoped to this page, so a cursor is a plain event id.
        after = request.headers.get("x-achilles-event-cursor")
        event_id = None
        if after is not None:
            if not re.fullmatch(r"[1-9][0-9]{0,18}", after) or int(after) > 2**63 - 1:
                raise HTTPException(400, "invalid cursor")
            event_id = int(after)

        deadline = asyncio.get_running_loop().time() + 4
        while True:
            try:
                reset, rows = await asyncio.to_thread(
                    store.page_event_batch, page_id, int(revision), credential_hash, event_id
                )
            except PermissionError:
                raise HTTPException(403, "forbidden") from None
            except ValueError:
                raise HTTPException(409, "stale revision") from None
            if reset or rows or asyncio.get_running_loop().time() >= deadline:
                break
            if await request.is_disconnected():
                return Response(status_code=204)
            await asyncio.sleep(0.25)

        events = [{**row, "type": "event", "id": str(row["id"])} for row in rows]
        if reset:
            events.insert(
                0,
                {
                    "type": "reset",
                    "page_id": page_id,
                    "oldest_id": events[0]["id"] if events else None,
                },
            )
        return JSONResponse(
            {
                "events": events,
                "cursor": str(rows[-1]["id"]) if rows else None if reset else after,
            },
            headers={"cache-control": "no-store"},
        )

    async def capped_json(request):
        raw = b""
        async for chunk in request.stream():  # stop reading at the cap, even for a chunked body
            raw += chunk
            if len(raw) > MAX_JSON_BODY:
                raise HTTPException(413, f"body must be at most {MAX_JSON_BODY} bytes")
        return json.loads(raw)

    async def page_route(request):
        trace_id = secrets.token_hex(16)

        def fail(code, status):
            return JSONResponse(route_error(code, trace_id), status_code=status)

        if request.method != "POST":
            return fail("method_not_allowed", 405)
        if not request.headers.get("origin"):
            return fail("forbidden", 403)
        try:
            page_id = await require_page_bearer(request)
        except HTTPException as exc:
            return fail("unauthorized" if exc.status_code == 401 else "forbidden", exc.status_code)
        if request.headers.get("content-type") != "application/json":
            return fail("invalid_request_headers", 400)
        try:
            body = await capped_json(request)
        except HTTPException:
            return fail("request_too_large", 413)
        except (ValueError, RecursionError):
            return fail("invalid_request", 400)
        if (
            not isinstance(body, dict)
            or set(body) != {"revision", "request"}
            or type(body["revision"]) is not int
            or body["revision"] < 1
        ):
            return fail("invalid_request", 400)
        if request.url.path.endswith("/jobs"):
            try:
                receipt = await asyncio.to_thread(
                    jobs.enqueue, page_id, body["request"], revision=body["revision"]
                )
            except PageRuntimeError as exc:
                return fail(
                    exc.code,
                    {"job_not_found": 404, "stale_revision": 409, "request_too_large": 413}.get(
                        exc.code, 400
                    ),
                )
            return JSONResponse(receipt, status_code=202, headers={"cache-control": "no-store"})
        result = await call_page_route(
            runtime, page_id, body["request"], revision=body["revision"], trace_id=trace_id
        )
        result.pop("logs", None)
        code = result.get("error")
        status = {
            "stale_revision": 409,
            "activation_in_progress": 409,
            "activation_cancelled": 409,
            "route_not_found": 404,
            "page_not_found": 404,
            "method_not_allowed": 405,
            "request_too_large": 413,
            "handler_timeout": 504,
            "runtime_busy": 503,
            "runtime_bind_unsafe": 503,
            "route_unavailable": 503,
            "invalid_request": 400,
            "invalid_path": 400,
            "invalid_request_headers": 400,
        }.get(code, 502 if code else 200)
        return JSONResponse(result, status_code=status, headers={"cache-control": "no-store"})

    async def json_object(request) -> dict:
        try:
            body = await capped_json(request)
        except ValueError:  # bad JSON, or a body that is not UTF-8
            body = None
        if not isinstance(body, dict):
            raise HTTPException(400, "body must be a JSON object")
        return body

    def records_headers(total: int) -> dict:
        return {"x-achilles-total": str(total), "cache-control": "no-store"}

    async def records(request):
        page_id = await page_bearer(request)
        collection = request.path_params["collection"]
        if request.method == "POST":
            body = await json_object(request)
            if not isinstance(body.get("record_id", ""), str):
                raise HTTPException(400, "record_id must be a string")
            try:
                inserted = await anyio.to_thread.run_sync(
                    store.insert_record, page_id, collection, body
                )
            except RecordExists as exc:
                raise HTTPException(409, "a record with this record_id already exists") from exc
            return JSONResponse(inserted)
        field = request.query_params.get("field")
        raw_equals = request.query_params.get("equals")
        raw_limit = request.query_params.get("limit", "100")
        try:
            limit = int(raw_limit)
        except ValueError as exc:
            raise HTTPException(400, "limit must be an integer") from exc
        if not 1 <= limit <= 100:
            raise HTTPException(400, "limit must be between 1 and 100")
        if field is not None or raw_equals is not None:
            if field is None or raw_equals is None:
                raise HTTPException(400, "field and equals must be used together")
            try:
                field_filter = {"field": field, "equals": json.loads(raw_equals)}
                records, total = await anyio.to_thread.run_sync(
                    store.matching_records, page_id, collection, field_filter, limit
                )
            except (json.JSONDecodeError, ValidationError) as exc:
                raise HTTPException(400, "invalid record filter") from exc
            return JSONResponse(records, headers=records_headers(total))
        records, total = await anyio.to_thread.run_sync(store.records, page_id, collection, limit)
        return JSONResponse(records, headers=records_headers(total))

    async def record(request):
        page_id = await page_bearer(request)
        collection = request.path_params["collection"]
        record_id = request.path_params["record_id"]
        if request.method == "DELETE":
            if not await anyio.to_thread.run_sync(
                store.delete_record, page_id, collection, record_id
            ):
                raise HTTPException(404, "record not found")
            return JSONResponse({"record_id": record_id, "deleted": True})
        body = await json_object(request)
        updated = await anyio.to_thread.run_sync(
            store.update_record, page_id, collection, record_id, body
        )
        if updated is None:
            raise HTTPException(404, "record not found")
        return JSONResponse(updated)

    async def rollback_tool(request):
        page_id = await require_page_bearer(request)
        try:
            body = await capped_json(request)
        except ValueError:  # bad JSON, or a body that is not UTF-8
            error = ValidationError("", "valid JSON object")
            return JSONResponse({"error": error_document(error)}, status_code=400)
        if not isinstance(body, dict):
            error = ValidationError("", "JSON object")
            return JSONResponse({"error": error_document(error)}, status_code=400)
        try:
            restored = await anyio.to_thread.run_sync(
                store.rollback_tool,
                page_id,
                request.path_params["name"],
                body.get("version"),
                body.get("expected_version"),
            )
        except ValidationError as exc:
            status = 409 if exc.code == "conflict" else 400
            return JSONResponse({"error": error_document(exc)}, status_code=status)
        except PermissionError:
            error = ValidationError(
                "", "create mode on", "forbidden", "turn on create mode to restore tools."
            )
            return JSONResponse({"error": error_document(error)}, status_code=403)
        await notify_tools_changed(page_id)
        return JSONResponse({"ok": True, **restored})

    async def versions(request):
        page_id = await require_page_bearer(request)
        return JSONResponse(
            await anyio.to_thread.run_sync(store.versions, page_id),
            headers={"cache-control": "no-store"},
        )

    async def restore_code(request):
        page_id = await require_page_bearer(request)
        try:
            body = await capped_json(request)
        except ValueError:  # bad JSON, or a body that is not UTF-8
            body = None
        if not isinstance(body, dict):
            error = ValidationError("", "JSON object")
            return JSONResponse({"error": error_document(error)}, status_code=400)
        try:
            restored = await anyio.to_thread.run_sync(
                store.restore_code, page_id, body.get("version"), body.get("expected_version")
            )
        except ValidationError as exc:
            status = 409 if exc.code == "conflict" else 400
            return JSONResponse({"error": error_document(exc)}, status_code=status)
        except PermissionError:
            error = ValidationError(
                "", "create mode on", "forbidden", "turn on create mode to restore code."
            )
            return JSONResponse({"error": error_document(error)}, status_code=403)
        return JSONResponse({"version": restored["revision"], **restored})

    async def create_mode(request):
        if not _same_origin(request):
            raise HTTPException(403, "same-origin request required")
        row = await anyio.to_thread.run_sync(store.page, request.path_params["id"])
        if row is None:
            raise HTTPException(404, "page not found")
        body = await json_object(request)
        enabled = body.get("enabled")
        if not isinstance(enabled, bool):
            raise HTTPException(400, "enabled must be boolean")
        row = await anyio.to_thread.run_sync(store.set_create_mode, row["id"], enabled)
        await notify_tools_changed(row["id"])
        return JSONResponse(
            {
                "id": row["id"],
                "create_mode": bool(row["create_mode"]),
                "notifications": ["notifications/tools/list_changed"],
            }
        )

    mcp, mcp_lifespan, notify_tools_changed = build_mcp(store, runtime, jobs, webhooks)

    @asynccontextmanager
    async def lifespan(app):
        with store.serve_lock():
            await anyio.to_thread.run_sync(store.recover_activations)
            if gateway is not None:
                recovery = await anyio.to_thread.run_sync(recover_page_subprocesses, store.root)
                app.state.hosted_pages = (
                    "available" if recovery.builds_available else "degraded",
                    "available"
                    if recovery.builds_available and render_dependencies_present()
                    else "degraded",
                )
            async with mcp_lifespan(app):
                jobs.start()
                try:
                    if gateway is not None:
                        await gateway.start()
                    yield
                finally:
                    try:
                        if gateway is not None:
                            await gateway.close()
                        await jobs.aclose()
                    finally:
                        await runtime.aclose()

    app = Starlette(
        lifespan=lifespan,
        routes=[
            Route("/api/zeta/discovery", _discovery if gateway is None else hosted_discovery),
            *(
                [Route("/ready", ready), WebSocketRoute("/api/zeta/socket", gateway.websocket)]
                if gateway is not None
                else []
            ),
            Route("/api/zeta/project-migration", _project_migration, methods=["POST"]),
            Route("/api/project-readme", _project_readme),
            Route("/api/pages", pages),
            Route("/api/chats", chats),
            Route("/api/chats/unsent", unsent_chats),
            Route("/api/chats/{session_id}", patch_chat, methods=["PATCH"]),
            Route("/api/pages/{id}/chats", register_chat, methods=["POST"]),
            Route("/api/pages/{id}/session", session, methods=["PUT"]),
            Route("/api/pages/{id}/credential", credential),
            Route("/api/pages/{id}/events", page_events),
            Route("/api/pages/{id}/webhooks/{name}/{action}", configure_webhook, methods=["POST"]),
            Route("/api/pages/{id}/events/live", page_events_live),
            Route("/api/pages/{id}/secrets", page_secrets),
            Route("/api/pages/{id}/secrets/{name}", page_secrets, methods=["PUT", "DELETE"]),
            Route("/api/pages/{id}/runtime-error", runtime_error, methods=["POST"]),
            Route("/api/pages/{id}/frame", page_frame),
            Route(
                "/api/pages/{id}/route",
                page_route,
                methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
            ),
            Route("/api/pages/{id}/jobs", page_route, methods=["POST"]),
            Route("/api/pages/{id}/jobs/{job}/retry", retry_job, methods=["POST"]),
            Route("/api/pages/{id}/frame-bootstrap.js", frame_bootstrap),
            Route("/api/pages/{id}/artifact/{digest}", page_artifact),
            Route("/api/pages/{id}/create-mode", create_mode, methods=["POST"]),
            Route("/api/pages/{id}/tools", page_tools),
            Route("/api/pages/{id}/tools/{name}/invoke", invoke_tool, methods=["POST"]),
            Route("/api/pages/{id}/tools/{name}/rollback", rollback_tool, methods=["POST"]),
            Route("/api/pages/{id}/versions", versions),
            Route("/api/pages/{id}/instructions", instructions, methods=["GET", "PUT"]),
            Route("/api/pages/{id}/code/restore", restore_code, methods=["POST"]),
            Route("/api/pages/{id}/records/{collection}", records, methods=["GET", "POST"]),
            Route(
                "/api/pages/{id}/records/{collection}/{record_id}",
                record,
                methods=["PATCH", "DELETE"],
            ),
            Route("/api/pages/{id}", patch_page, methods=["PATCH"]),
            Route("/api/pages/{route:path}", page),
            Mount("/mcp", app=mcp),
            Route("/", _app),
            Route("/assets/{path:path}", _asset),
            Route("/{path:path}", _app),
        ],
    )
    if gateway is not None:
        app.state.hosted_zeta = gateway
        app.state.hosted_pages = ("degraded", "degraded")
    app.state.shell_token = shell_token
    app.state.store = store
    app.state.page_runtime = runtime
    app.state.migration_failed = {}
    if gateway is None:
        return PageAuthMiddleware(app, store, webhooks)
    app.add_middleware(PageAuthMiddleware, store=store, webhooks=webhooks)
    return HostedIdentityGate(
        app,
        login=login or "",
        public_origin=public_origin or "",
        proxy_peer="127.0.0.1",
        backend_origin=origin,
    )


def _static_root() -> Path:
    return Path(__file__).parents[2] / "apps/web/dist"


def _static_file(root: Path, name: str) -> Path:
    candidate = (root / name).resolve()
    if root.resolve() not in candidate.parents or not candidate.is_file():
        raise HTTPException(404, "static file not found")
    return candidate


def _asset(request):
    return FileResponse(_static_file(_static_root() / "assets", request.path_params["path"]))


def _app(request):
    html = _static_file(_static_root(), "index.html").read_text()
    marker = '<meta name="achilles-shell" content="' + request.app.state.shell_token + '">'
    gateway = getattr(request.app.state, "hosted_zeta", None)
    headers = None
    if gateway is not None:
        if gateway.fixed_session_id is None:
            raise HTTPException(
                503, "hosted chat unavailable", headers={"cache-control": "no-store"}
            )
        hosted = json.dumps({"transport": "hosted", "fixed_session_id": gateway.fixed_session_id})
        marker += f'<meta name="achilles-zeta" content="{escape(hosted, quote=True)}">'
        headers = {"cache-control": "no-store"}
    if "<head>" in html:
        html = html.replace("<head>", "<head>" + marker, 1)
    else:
        html = marker + html
    return HTMLResponse(html, headers=headers)


def _text(value: str) -> str:
    # drops lone surrogates (a client cut through an emoji); sqlite cannot store them
    return value.encode("utf-8", "ignore").decode()


CHAT_FIELDS = {
    "title",
    "last_state",
    "titled_by_user",
    "first_message",
    "message",
    "archived",
    "expected_last_state",
    "expected_state_version",
}


def _validated_chat_changes(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict) or not body or not set(body) <= CHAT_FIELDS:
        raise HTTPException(
            400,
            "provide only title, last_state, titled_by_user, first_message, message, archived,"
            " or expected_last_state and expected_state_version",
        )
    # expected_*: a compare-and-set of last_state, both together with last_state
    expected = {"expected_last_state", "expected_state_version"} & set(body)
    version = body.get("expected_state_version")
    if expected and (
        len(expected) != 2
        or "last_state" not in body
        or body["expected_last_state"] not in {None, "idle", "running", "approval", "failed"}
        or type(version) is not int
        or version < 0
    ):
        raise HTTPException(
            400, "expected_last_state and expected_state_version go together with last_state"
        )
    # message: a user send (send or steer), the only write that moves a chat in the list
    if "message" in body and body["message"] is not True:
        raise HTTPException(400, "message must be true")
    if "first_message" in body:
        first = body["first_message"]
        if not isinstance(first, str) or len(first) > 200:
            raise HTTPException(400, "first_message must be a string of at most 200 characters")
        body["first_message"] = _text(first).strip() or None
    title = body.get("title")
    if "title" in body and (title is not None and not isinstance(title, str)):
        raise HTTPException(400, "title must be a string or null")
    if isinstance(title, str):
        if len(title) > 200:
            raise HTTPException(400, "title must be at most 200 characters")
        body["title"] = title = _text(title)
    state = body.get("last_state")
    if "last_state" in body and state not in {None, "idle", "running", "approval", "failed"}:
        raise HTTPException(400, "invalid last_state")
    if "titled_by_user" in body and not isinstance(body["titled_by_user"], bool):
        raise HTTPException(400, "titled_by_user must be a boolean")
    if "archived" in body and not isinstance(body["archived"], bool):
        raise HTTPException(400, "archived must be a boolean")
    if body.get("titled_by_user") is True and not (isinstance(title, str) and title.strip()):
        raise HTTPException(400, "a user title must not be blank")
    return body
