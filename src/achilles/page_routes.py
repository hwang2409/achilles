"""Route dispatch shared by the browser proxy and page-bound MCP tools."""

import asyncio
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass, field

from .page_activation import ActivationError
from .page_package import METHODS, ROUTE_PATH
from .page_runtime import _BODY, PageRuntime, PageRuntimeError, _json
from .pages import append_page_event, page_manifest

REQUEST_HEADERS = {"accept", "content-type"}
RESPONSE_HEADERS = {"content-type"}


def route_error(code, trace_id):
    return {"error": code, "trace_id": trace_id}


def _headers(value, allowed, code):
    if not isinstance(value, dict) or len(value) > len(allowed):
        raise PageRuntimeError(code)
    output = {}
    for key, text in value.items():
        if (
            not isinstance(key, str)
            or key.lower() not in allowed
            or key.lower() in output
            or not isinstance(text, str)
            or not re.fullmatch(r"[ -~]{1,256}", text)
            or (key.lower() == "content-type" and text.lower() != "application/json")
        ):
            raise PageRuntimeError(code)
        output[key.lower()] = text
    return output


def _limited(value, overflow, invalid):
    try:
        size = len(_json(value))
    except (ValueError, TypeError, RecursionError):
        raise PageRuntimeError(invalid) from None
    if size > _BODY:
        raise PageRuntimeError(overflow)


def _request(args):
    if not isinstance(args, dict) or set(args) - {"method", "path", "query", "headers", "body"}:
        raise PageRuntimeError("invalid_request")
    method, path = args.get("method"), args.get("path")
    if method not in METHODS:
        raise PageRuntimeError("method_not_allowed")
    if not isinstance(path, str) or len(path) > 200 or not re.fullmatch(ROUTE_PATH, path):
        raise PageRuntimeError("invalid_path")
    query = args.get("query", {})
    if not isinstance(query, dict) or any(not isinstance(v, str) for v in query.values()):
        raise PageRuntimeError("invalid_request")
    value = {
        "method": method,
        "path": path,
        "query": query,
        "body": args.get("body"),
        "headers": _headers(args.get("headers", {}), REQUEST_HEADERS, "invalid_request_headers"),
    }
    _limited(value, "request_too_large", "invalid_request")
    return value


def _response(value):
    if not isinstance(value, dict) or set(value) != {"status", "headers", "body"}:
        raise PageRuntimeError("invalid_response")
    status = value["status"]
    if type(status) is not int or not (200 <= status <= 599) or 300 <= status < 400:
        raise PageRuntimeError("invalid_response")
    value["headers"] = _headers(value["headers"], RESPONSE_HEADERS, "invalid_response_headers")
    if status in (204, 205) and value["body"] is not None:
        raise PageRuntimeError("invalid_response")
    _limited(value, "result_too_large", "invalid_response")
    return value


def _redact(logs):
    # Do not forward host or child protocol credentials, common token formats or control bytes.
    logs = re.sub(
        r"(?im)\b(?:bearer\s+\S+|(?:authorization|cookie|api[_-]?key|password|secret|token)\s*[:=].*)",
        "[redacted]",
        logs,
    )
    logs = re.sub(r"[A-Za-z0-9_+./=-]{32,}", "[redacted]", logs)
    return "".join(ch for ch in logs if ch in "\n\t" or ch.isprintable()).strip()[:2000]


@dataclass
class _RouteCall:
    trace_id: str
    revision: int | None
    logs: list[str] = field(default_factory=list)

    async def dispatch(self, runtime, page_id, args):
        request = _request(args)
        code = await asyncio.to_thread(runtime.store.page_code, page_id)
        active = code["version"] if code else None
        if self.revision is not None and self.revision != active:
            raise PageRuntimeError("stale_revision")
        self.revision = active
        routes = page_manifest(code).get("routes", []) if code else []
        for route in routes:
            if route["path"] == request["path"] and route["method"] == request["method"]:
                return _response(
                    await runtime.invoke_admitted(
                        page_id,
                        route["export"],
                        request,
                        trace_id=self.trace_id,
                        logs=self.logs.append,
                    )
                )
        if any(route["path"] == request["path"] for route in routes):
            raise PageRuntimeError("method_not_allowed")
        raise PageRuntimeError("route_not_found")

    def event(self, store, page_id, state, summary, logs):
        with store.transaction() as db:
            append_page_event(
                db,
                page_id,
                self.revision,
                kind="handler",
                state=state,
                summary=summary,
                detail=logs,
                trace_id=self.trace_id,
            )


async def call_page_route(
    runtime: PageRuntime, page_id: str, args, *, revision=None, trace_id=None
):
    call = _RouteCall(trace_id or secrets.token_hex(16), revision)
    start = time.monotonic()
    try:
        result = await runtime.store.activation.run(
            page_id, lambda: call.dispatch(runtime, page_id, args)
        )
        state, summary = "ok", f"Route returned HTTP {result['status']}"
    except (ActivationError, PageRuntimeError) as exc:
        code = exc.code if isinstance(exc, PageRuntimeError) else str(exc)
        result = route_error(code, call.trace_id)
        state, summary = "error", code
    except sqlite3.Error:
        return route_error("route_unavailable", call.trace_id)
    logs = _redact("\n".join(call.logs))
    try:
        await asyncio.to_thread(call.event, runtime.store, page_id, state, summary, logs)
    except sqlite3.Error:
        return route_error("route_unavailable", call.trace_id)
    return {
        **result,
        "trace_id": call.trace_id,
        "logs": logs,
        "duration_ms": round((time.monotonic() - start) * 1000),
    }
