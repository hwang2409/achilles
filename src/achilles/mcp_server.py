from __future__ import annotations

import asyncio
import json
import secrets
from contextlib import asynccontextmanager
from typing import Any

import anyio
from mcp.server.lowlevel import Server
from mcp.server.lowlevel.server import NotificationOptions
from mcp.types import (
    CallToolResult,
    ImageContent,
    ListToolsResult,
    TextContent,
    Tool,
    ToolAnnotations,
)

from .page_activation import ActivationError
from .page_data import PageDataError
from .page_package import JOB_NAME, METHODS
from .page_routes import call_page_route
from .page_runtime import PageRuntime, PageRuntimeError
from .pages import (
    CREATE_PAGE_SCHEMA,
    EDIT_PAGE_SCHEMA,
    FILES_SCHEMA,
    READ_PAGE_FILE_SCHEMA,
    RESTORE_VERSION_SCHEMA,
    PageStore,
    append_page_event,
    bounded_inspect,
    edits_own_page,
)
from .records import call_record, list_input_schema
from .render_page import RENDER_PAGE_SCHEMA, RenderError, render_page
from .tools import (
    BUILTIN_TOOL_NAMES,
    CREATE_TOOL_SCHEMA,
    derived_output_schema,
    published_input_schema,
)
from .validation import ValidationError, error_document, validate_schema

_UPDATE_TOOL_EXAMPLE = {
    "bundle": {
        "format_version": 1,
        "kind": "data_operation",
        "name": "update_item",
        "description": "update an item",
        "input_schema": {
            "type": "object",
            "properties": {
                "record_id": {"type": "string"},
                "revision": {"type": "integer"},
            },
            "required": ["record_id", "revision"],
        },
        "implementation": {
            "operation": "update",
            "collection": "items",
            "data_schema": {"type": "object"},
        },
    }
}
_UPDATE_TOOL_EXAMPLE_TEXT = json.dumps(_UPDATE_TOOL_EXAMPLE, separators=(",", ":"))
_FIELD_GUIDANCE = (
    "Use the user's exact field words: if they say verdict, name it verdict, not label. "
    "If status, done, verdict, rating, or another field will change later, also create an "
    "update tool. "
)

PAGE_RECORDS_API = (
    "The page stores its data with window.achilles.records (each call returns a Promise; "
    "collections belong to this page): list(collection) returns at most 100 records newest "
    "first, each with record_id; insert(collection, document) returns the new record; "
    "update(collection, record_id, fields) merges fields into the record and returns it; "
    "delete(collection, record_id) removes it. A failed call rejects with {detail}. "
    "Ask for confirmation inside the page, not with confirm() or alert(). "
)
RENDER_WAIT_SECONDS = 5
PAGE_JSON_EXAMPLE = {
    "format_version": 1,
    "client": "src/main.tsx",
    "server": "server/index.ts",
    "capabilities": ["sql"],
    "migrations": ["migrations/0001_init.sql"],
    "routes": [{"name": "notes", "method": "GET", "path": "/api/notes", "export": "notes"}],
    "jobs": [
        {"name": "store", "export": "store", "max_attempts": 3},
        {"name": "count", "export": "count"},
    ],
    "schedules": [{"name": "hourly", "job": "count", "interval_seconds": 3600}],
    "webhooks": {"notes": {"job": "store", "delivery_id_header": "X-Delivery-ID"}},
}
PAGE_JSON_HELP = (
    "page.json allows only these keys: format_version 1; client src/...; server server/... "
    '(needed for routes, jobs, secrets); capabilities [] or ["sql"]; migrations '
    '["migrations/NNNN_name.sql"] listing every migration file in increasing order (needs '
    'sql; never edit an applied one); secrets ["UPPER_NAME"]; routes [{name, method, path, '
    "export}]; jobs [{name, export, max_attempts?}] (1-10, default 1 means no retry); "
    "schedules [{name, job, interval_seconds} or {name, job, cron, timezone}] (numeric "
    'five-field cron, IANA timezone); webhooks {"<name>": {job, delivery_id_header?}}, an '
    "object keyed by name. Set delivery_id_header so a retried delivery with the same ID "
    "returns the first receipt instead of queueing a duplicate job. A webhook job receives "
    "input {body, headers}. Example: " + json.dumps(PAGE_JSON_EXAMPLE, separators=(",", ":")) + ". "
)
RENDER_AFTER_BUILD = "After a visual change, call render_page to see the result. "

INSPECT_PAGE_SCHEMA = {
    "type": "object",
    "properties": {
        "route": {"type": "string"},
        "page_id": {"type": "string"},
        "events": {"type": "boolean", "description": "Include the latest page health events."},
    },
    "additionalProperties": False,
}
INSPECT_PAGE_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "route": {"type": "string"},
        "title": {"type": "string"},
        "create_mode": {"type": "boolean"},
        "code": {"type": ["object", "null"]},
        "candidate": {"type": ["object", "null"]},
        "secrets": {
            "type": "object",
            "properties": {
                name: {"type": "array", "items": {"type": "string"}}
                for name in ("declared", "granted", "missing")
            },
            "additionalProperties": False,
        },
        "events": {"type": "array", "items": {"type": "object"}},
        "tools": {"type": "array", "items": {"type": "object"}},
        "collections": {
            "type": "object",
            "additionalProperties": {"type": "integer", "minimum": 0},
        },
        "truncated": {"type": "boolean"},
    },
    "required": ["route", "title", "create_mode", "code", "tools", "collections"],
    "additionalProperties": False,
}


def _token(context):
    request = context.request
    return request.scope.get("state", {}).get("token") if request else None


def _remove_connection(sessions: dict[str, set], page_id: str, connection) -> None:
    page_sessions = sessions.get(page_id)
    if page_sessions is None:
        return
    page_sessions.difference_update(
        session for session in tuple(page_sessions) if session._connection is connection
    )
    if not page_sessions:
        sessions.pop(page_id, None)


def _text(value: Any) -> CallToolResult:
    return CallToolResult(
        content=[TextContent(type="text", text=json.dumps(value, sort_keys=True))]
    )


def _safe_error(exc: ValidationError) -> CallToolResult:
    return CallToolResult(
        isError=True,
        content=[
            TextContent(
                type="text",
                text=json.dumps(error_document(exc), sort_keys=True),
            )
        ],
    )


def _write_error(exc: ValidationError) -> CallToolResult:
    document = {"error": exc.code, "diagnostics": exc.hint, **(exc.current or {})}
    if "trace_id" not in document:
        document["trace_id"] = secrets.token_hex(16)
    text = json.dumps(document)
    return CallToolResult(isError=True, content=[TextContent(type="text", text=text)])


def _inspect_result(value: dict[str, Any]) -> CallToolResult:
    _, encoded = bounded_inspect(value)
    return CallToolResult(content=[TextContent(type="text", text=encoded)])


def _inspect_error() -> CallToolResult:
    return _safe_error(ValidationError("", "authorized page", "forbidden"))


def _render_health(result: dict[str, Any]) -> tuple[bool, str]:
    # Screenshots, visible text, console output and request URLs can carry secrets.
    counts = {
        label: len(result.get(key, []))
        for key, label in (
            ("page_errors", "Page error entries"),
            ("console_errors", "Console error entries"),
            ("failed_requests", "Failed request entries"),
            ("bridge_rejections", "Bridge rejection entries"),
        )
    }
    ready, timed_out = result.get("ready"), result.get("timed_out")
    failed = bool(not ready or timed_out or result.get("error") or any(counts.values()))
    detail = "\n".join(
        (
            f"Ready: {'yes' if ready else 'no'}",
            f"Timed out: {'yes' if timed_out else 'no'}",
            *(f"{label}: {count}" for label, count in counts.items()),
            f"Screenshot returned to chat: {'yes' if result.get('screenshot') else 'no'}",
        )
    )
    return failed, detail


def _with_note(result: dict[str, Any], note: str | None) -> dict[str, Any]:
    if note:
        result["note"] = note
    return result


def _validate_create(name: str, args: Any) -> None:
    schema = {
        "create_page": CREATE_PAGE_SCHEMA,
        "create_tool": CREATE_TOOL_SCHEMA,
        "restore_version": RESTORE_VERSION_SCHEMA,
    }[name]
    try:
        validate_schema(args, schema)
    except ValidationError as exc:
        if name == "create_page" and exc.path == "/route" and exc.expected.startswith("pattern "):
            exc.hint = "Use a valid page route whose first segment is not reserved."
        bundle = args.get("bundle") if isinstance(args, dict) else None
        if (
            name == "create_tool"
            and isinstance(bundle, dict)
            and "page" in bundle
            and exc.path.startswith("/bundle")
        ):
            exc.hint = "`page` goes at the top level, not inside `bundle`"
        raise


_JOB_ID_SCHEMA = {
    "type": "object",
    "properties": {"id": {"type": "string", "pattern": "^[a-f0-9]{32}$"}},
    "required": ["id"],
    "additionalProperties": False,
}
_JOB_TOOLS = (
    Tool(
        name="run_page_job",
        description="Enqueue a named job from this page's active page.json. "
        "Returns immediately. Delivery is at-least-once; "
        "an idempotency key deduplicates enqueue, not effects.",
        inputSchema={
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "input": {},
                "idempotency_key": {"type": "string"},
            },
            "required": ["name"],
            "additionalProperties": False,
        },
    ),
    Tool(
        name="inspect_page_job",
        description="Inspect this page's job input, lease, attempts, logs, output and trace. "
        "Delivery is at-least-once; attempts can repeat effects.",
        inputSchema=_JOB_ID_SCHEMA,
        annotations=ToolAnnotations(readOnlyHint=True),
    ),
    Tool(
        name="list_page_jobs",
        description="List up to 50 recent jobs for this page.",
        inputSchema={"type": "object", "additionalProperties": False},
        annotations=ToolAnnotations(readOnlyHint=True),
    ),
    Tool(
        name="cancel_page_job",
        description="Cancel a queued or running job for this page. "
        "Does not roll back effects already made.",
        inputSchema=_JOB_ID_SCHEMA,
    ),
    Tool(
        name="retry_page_job",
        description="Queue a new job with a failed job's stored input on the active revision. "
        "Returns the new job's receipt. The failed job is unchanged; retrying it again "
        "returns the same retry receipt.",
        inputSchema=_JOB_ID_SCHEMA,
    ),
    Tool(
        name="list_page_schedules",
        description="List this page's schedules, including disabled declarations, "
        "last and next UTC occurrence, and the last enqueue error.",
        inputSchema={"type": "object", "additionalProperties": False},
        annotations=ToolAnnotations(readOnlyHint=True),
    ),
    Tool(
        name="configure_page_webhook",
        description="Rotate, revoke or test a declared webhook for this page. Use rotate to set it "
        "up. A rotate result contains the new bearer once. Keep it out of page source, logs and "
        "chat. test sends body as one JSON delivery to the enabled hook through the real ingress "
        "path (delivery_id sets its delivery ID header) and returns receipt_id and job_id for "
        "inspect_page_job; it never needs or returns the bearer.",
        inputSchema={
            "type": "object",
            "additionalProperties": False,
            "required": ["name", "action"],
            "properties": {
                "name": {"type": "string", "pattern": f"^{JOB_NAME}$"},
                "action": {"enum": ["rotate", "revoke", "test"]},
                "body": {},
                "delivery_id": {"type": "string"},
            },
        },
    ),
)


def build_mcp(store: PageStore, runtime: PageRuntime, jobs, webhooks):
    sessions: dict[str, set] = {}
    # each render holds a worker thread for up to ~35 s; two at once leaves threads for store calls
    renders = anyio.Semaphore(2)

    async def principal(context):
        token = _token(context)
        return await anyio.to_thread.run_sync(store.authenticate, token) if token else None

    async def remove_connection(page_id: str, connection) -> None:
        _remove_connection(sessions, page_id, connection)

    async def notify(page_id: str) -> None:
        for session in list(sessions.get(page_id, ())):
            await session.send_tool_list_changed()

    async def list_tools(context, _params) -> ListToolsResult:
        page = await principal(context)
        if not page:
            return ListToolsResult(tools=[])
        page_sessions = sessions.setdefault(page["id"], set())
        page_sessions.add(context.session)
        connection = context.session._connection
        cleanup_key = f"achilles-session-cleanup:{page['id']}"
        if not connection.state.get(cleanup_key):
            connection.state[cleanup_key] = True
            connection.exit_stack.push_async_callback(remove_connection, page["id"], connection)
        create_status = "ON" if page["create_mode"] else "OFF"
        can_edit = edits_own_page(page)
        edit_tools: list[Tool] = [
            Tool(
                name="write_page",
                description="write and compile React/TypeScript that mounts into #root; writes are immediate and audited. "  # noqa: E501
                "Pass files as a path-to-text map: page.json, package.json "
                '({"dependencies":{...}}), and the files it lists under src/, server/, '
                "migrations/. "
                + PAGE_JSON_HELP
                + "The client calls window.achilles.server.request(path, "
                "{method, query, headers, body}). A route export receives "
                "({method,path,query,headers,body}, ctx) and returns {status,headers,body} with a "
                "JSON body; a job export receives (input, ctx). With sql granted, use "
                "ctx.sql(sql, parameters) or ctx.transaction([{sql, parameters}]). "
                "For a small change use edit_page. " + RENDER_AFTER_BUILD + PAGE_RECORDS_API,
                inputSchema={
                    "type": "object",
                    "properties": {
                        "source": {
                            "type": "string",
                            "description": "single-file client source; pass with dependencies, "
                            "not with files",
                        },
                        "files": {
                            **FILES_SCHEMA,
                            "description": "the whole page as a path-to-text map; pass alone",
                        },
                        "dependencies": {
                            "type": "object",
                            "additionalProperties": {"type": "string"},
                            "description": "npm dependencies for source; pass with source",
                        },
                        "expected_revision": {
                            "type": ["integer", "null"],
                            "description": "the newest code revision: the candidate revision "
                            "if the newest build failed, else the active one",
                        },
                    },
                    "additionalProperties": False,
                },
            ),
            Tool(
                name="read_page_file",
                description=(
                    "read one listed file of this page's newest code by lines (see inspect_page). "
                    "If the newest build failed, "
                    "this is that failed code, so you can fix it. Returns revision for "
                    "edit_page and next_offset while more lines remain."
                ),
                inputSchema=READ_PAGE_FILE_SCHEMA,
                annotations=ToolAnnotations(readOnlyHint=True),
            ),
            Tool(
                name="edit_page",
                description=(
                    "change one file of this page's code with exact replacements, without "
                    "resending the whole file. Each old_string must occur exactly once; edits "
                    "apply in order. Pass the revision read_page_file returned as "
                    "expected_revision. The result compiles like write_page; if an edit does "
                    "not match, nothing changes. " + RENDER_AFTER_BUILD
                ),
                inputSchema=EDIT_PAGE_SCHEMA,
            ),
            Tool(
                name="render_page",
                description=(
                    "open this page's compiled code in headless chromium at 1440 x 900 and "
                    "return a screenshot plus the visible text, console errors, page errors, "
                    "failed requests, and bridge rejections. The page reads its real records and "
                    "its server.request calls run the real route handlers, writes included; "
                    "record writes and jobs are refused and live events do not arrive."
                    + (
                        " In create mode, pass route or page_id to render a page this chat created."
                        if page["create_mode"]
                        else ""
                    )
                ),
                inputSchema=RENDER_PAGE_SCHEMA,
            ),
        ]
        tools: list[Tool] = [
            *_JOB_TOOLS,
            Tool(
                name="call_page_route",
                description="Call an exact route in this page's active revision in Docker. "
                "Returns status, headers, JSON body, logs, duration_ms and trace_id, "
                "or error and trace_id. "
                "This executes the handler and may have side effects.",
                inputSchema={
                    "type": "object",
                    "properties": {
                        "method": {"enum": list(METHODS)},
                        "path": {"type": "string"},
                        "query": {"type": "object", "additionalProperties": {"type": "string"}},
                        "body": {},
                    },
                    "required": ["method", "path"],
                    "additionalProperties": False,
                },
            ),
            Tool(
                name="query_page_db",
                description="Run one bound, read-only SQL statement against this page's database. "
                "Returns columns, rows and changes (zero), or a stable error. "
                "No database selector.",
                inputSchema={
                    "type": "object",
                    "properties": {"sql": {"type": "string"}, "parameters": {"type": "array"}},
                    "required": ["sql"],
                    "additionalProperties": False,
                },
                annotations=ToolAnnotations(readOnlyHint=True),
            ),
            Tool(
                name="inspect_page",
                description=(
                    f"this chat is on the page at route {page['route']!r} (title {page['title']!r}); "  # noqa: E501
                    f"create mode is currently {create_status}"
                    + (
                        "; this chat can still change this page with write_page or edit_page and "
                        "restore its code; creating pages and tools needs create mode. "
                        if can_edit and not page["create_mode"]
                        else ". "
                    )
                    + "Inspect the active React package (file sizes, dependency versions), a "
                    "newer failed build as candidate with its diagnostics, code revision "
                    "history, record counts, tools, and pages created by this page. "
                    "Secrets lists declared, granted, and missing names only. Declare names in "
                    "page.json and ask the user to set values in Page health, never in chat. "
                    "Set events to true to include the latest page health events."
                ),
                inputSchema=INSPECT_PAGE_SCHEMA,
                outputSchema=INSPECT_PAGE_OUTPUT_SCHEMA,
                annotations=ToolAnnotations(readOnlyHint=True),
            ),
        ]
        restore_tool = Tool(
            name="restore_version",
            description=(
                "restore an earlier code or tool revision by appending a copy, so history is kept. "  # noqa: E501
                "First call inspect_page. Pass the active revision as expected_version."
                + ("" if page["create_mode"] else " Tool revisions need create mode.")
            ),
            inputSchema=RESTORE_VERSION_SCHEMA,
        )
        if can_edit:
            tools[:0] = edit_tools
        if can_edit and not page["create_mode"]:
            tools.append(restore_tool)
        elif page["create_mode"]:
            tools.extend(
                [
                    Tool(
                        name="create_page",
                        description=(
                            "create and compile a React page; available only in create mode. "
                            "Provide source that mounts into #root and its dependencies, or omit package for a minimal React shell. "  # noqa: E501
                            + RENDER_AFTER_BUILD
                            + PAGE_RECORDS_API
                            + _FIELD_GUIDANCE
                        ),
                        inputSchema=CREATE_PAGE_SCHEMA,
                    ),
                    Tool(
                        name="create_tool",
                        description=(
                            "create a page-owned immutable declarative data tool version; "
                            + _FIELD_GUIDANCE
                            + "For an update tool, use this minimal example: "
                            + _UPDATE_TOOL_EXAMPLE_TEXT
                            + ". revision comes from list/get results; omit output_schema because it is derived; bundle <= 64 KB"  # noqa: E501
                        ),
                        inputSchema=CREATE_TOOL_SCHEMA,
                    ),
                    restore_tool,
                ]
            )
        bundles = await anyio.to_thread.run_sync(store.page_tools, page["id"])
        connection.state[f"achilles-tool-versions:{page['id']}"] = {
            bundle["name"]: bundle["version"] for bundle in bundles
        }
        for bundle in bundles:
            description = bundle["description"]
            output_schema, publish_output_schema = derived_output_schema(bundle)
            input_schema = bundle["input_schema"]
            if bundle["implementation"]["operation"] == "update":
                description += (
                    "; read or list first, then pass the returned revision; record_id "
                    "and revision are for tool calls, not to show the user"
                )
            if bundle["implementation"]["operation"] == "list":
                description += (
                    "; newest first; record_id and revision are for tool calls, not to "
                    "show the user"
                )
                input_schema = list_input_schema(input_schema)
            tools.append(
                Tool(
                    name=bundle["name"],
                    description=description,
                    inputSchema=input_schema,
                    outputSchema=output_schema if publish_output_schema else None,
                )
            )
        return ListToolsResult(
            tools=[
                tool.model_copy(update={"input_schema": published_input_schema(tool.input_schema)})
                for tool in tools
            ]
        )

    async def write_page(page, args) -> CallToolResult:
        # the shape rule lives here, not in the schema: Anthropic rejects a top-level oneOf
        single = {"source", "dependencies"}
        files_only = "files" in args and not single & args.keys()
        source_only = "files" not in args and single <= args.keys()
        if not (files_only or source_only):
            return _write_error(
                ValidationError(
                    "",
                    "files, or source with dependencies",
                    hint="pass exactly one shape: files alone, or source with dependencies",
                )
            )
        try:
            result = await anyio.to_thread.run_sync(
                store.write_page,
                page["id"],
                args.get("source", ""),
                args.get("dependencies", {}),
                args.get("expected_revision"),
                args.get("files"),
            )
        except ValidationError as exc:
            return _write_error(exc)
        return CallToolResult(content=[TextContent(type="text", text=json.dumps(result))])

    async def read_page_file(page, args) -> CallToolResult:
        try:
            validate_schema(args, READ_PAGE_FILE_SCHEMA)
            result = await anyio.to_thread.run_sync(
                store.read_page_file,
                page["id"],
                args["path"],
                args.get("offset", 0),
                args.get("limit", 500),
            )
        except ValidationError as exc:
            return _safe_error(exc)
        return _text(result)

    async def edit_page(page, args) -> CallToolResult:
        try:
            validate_schema(args, EDIT_PAGE_SCHEMA)
            result = await anyio.to_thread.run_sync(
                store.edit_page, page["id"], args["path"], args["edits"], args["expected_revision"]
            )
        except ValidationError as exc:
            # a build failure reads like write_page's; a bad edit or stale revision is a plain error
            if exc.path == "/source" or (exc.current and "trace_id" in exc.current):
                return _write_error(exc)
            return _safe_error(exc)
        return _text(result)

    async def render(context, page, args) -> CallToolResult:
        try:
            validate_schema(args, RENDER_PAGE_SCHEMA)
            if "route" in args and "page_id" in args:
                raise ValidationError("", "one selector", "invalid_input")
        except ValidationError as exc:
            return _safe_error(exc)
        target = page
        if "route" in args or "page_id" in args:
            target = await anyio.to_thread.run_sync(
                store.page, args.get("route", args.get("page_id"))
            )
            # another page needs create mode and must be one this chat's page created
            if target is None or (
                target["id"] != page["id"]
                and not (page["create_mode"] and target["created_by_page_id"] == page["id"])
            ):
                return _inspect_error()
        code = await anyio.to_thread.run_sync(store.page_code, target["id"])
        if not code:
            return _safe_error(ValidationError("", "a compiled page", "no_code"))

        def record_render(summary: str, detail: str, *, ok: bool = False, revision=None):
            with store.transaction() as db:
                append_page_event(
                    db,
                    target["id"],
                    revision or code["version"],
                    kind="render",
                    state="ok" if ok else "error",
                    summary=summary,
                    detail=detail,
                )

        credential = (
            _token(context)
            if target["id"] == page["id"]
            else await anyio.to_thread.run_sync(store.ensure_credential, target["id"])
        )
        host, port = context.request.scope["server"]
        host = f"[{host}]" if ":" in host else host
        try:
            with anyio.fail_after(RENDER_WAIT_SECONDS):
                await renders.acquire()
        except TimeoutError:
            busy = "render_page is busy with other renders; try again"
            return CallToolResult(isError=True, content=[TextContent(type="text", text=busy)])
        try:
            result = await anyio.to_thread.run_sync(
                render_page, f"http://{host}:{port}", target["id"], credential
            )
        except RenderError as exc:
            await anyio.to_thread.run_sync(
                record_render, "Render failed", "The Chromium runner did not return a result."
            )
            return CallToolResult(isError=True, content=[TextContent(type="text", text=str(exc))])
        finally:
            renders.release()
        failed, detail = _render_health(result)
        await anyio.to_thread.run_sync(
            lambda: record_render(
                "Render reported errors" if failed else "Render succeeded",
                detail,
                ok=not failed,
                revision=result.get("revision"),
            )
        )
        screenshot = result.pop("screenshot", None)
        content: list[TextContent | ImageContent] = [
            TextContent(type="text", text=json.dumps(result, sort_keys=True))
        ]
        if screenshot:
            content.insert(0, ImageContent(type="image", data=screenshot, mimeType="image/jpeg"))
        return CallToolResult(isError=not result.get("ready"), content=content)

    async def inspect_page(page, args) -> CallToolResult:
        try:
            validate_schema(args, INSPECT_PAGE_SCHEMA)
            if "route" in args and "page_id" in args:
                raise ValidationError("", "one selector", "invalid_input")
            target = page
            if "route" in args or "page_id" in args:
                target = await anyio.to_thread.run_sync(
                    store.page, args.get("route", args.get("page_id"))
                )
            if target is None or (
                target["id"] != page["id"] and target["created_by_page_id"] != page["id"]
            ):
                return _inspect_error()
            summary = await anyio.to_thread.run_sync(
                store.inspect_page, target["id"], args.get("events", False)
            )
            if target["id"] == page["id"]:
                summary["webhooks"] = await asyncio.to_thread(webhooks.list, target["id"])
            return _inspect_result(summary)
        except ValidationError as exc:
            return _safe_error(exc)
        except (KeyError, TypeError, ValueError, json.JSONDecodeError):
            return _inspect_error()

    async def restore_version(page, args) -> dict[str, Any]:
        if args.get("route", page["route"]) != page["route"]:
            raise ValidationError(
                "/route", "this page", "forbidden", "To change another page, open that page's chat."
            )
        if args["kind"] == "code":
            restored = await anyio.to_thread.run_sync(
                store.restore_code, page["id"], args["version"], args["expected_version"]
            )
            return {"kind": "code", **restored}
        if "name" not in args:
            raise ValidationError("/name", "a tool name when kind is tool")
        restored = await anyio.to_thread.run_sync(
            store.rollback_tool, page["id"], args["name"], args["version"], args["expected_version"]
        )
        return {"kind": "tool", **restored}

    async def call_tool(context, params) -> CallToolResult:
        page = await principal(context)
        if not page:
            return CallToolResult(
                isError=True, content=[TextContent(type="text", text="forbidden")]
            )
        args = params.arguments or {}
        page_editors = {
            "write_page": write_page,
            "read_page_file": read_page_file,
            "edit_page": edit_page,
        }
        if params.name in page_editors:
            if not edits_own_page(page):
                return CallToolResult(
                    isError=True,
                    content=[TextContent(type="text", text="forbidden: create mode is off")],
                )
            return await page_editors[params.name](page, args)
        if params.name == "render_page":
            if not edits_own_page(page):
                return CallToolResult(
                    isError=True,
                    content=[TextContent(type="text", text="forbidden: create mode is off")],
                )
            return await render(context, page, args)
        if params.name == "call_page_route" and page["archived_at"] is None:
            result = await call_page_route(runtime, page["id"], args)
            return CallToolResult(
                isError="error" in result,
                content=[TextContent(type="text", text=json.dumps(result))],
            )
        job_tool = next((tool for tool in _JOB_TOOLS if tool.name == params.name), None)
        if job_tool is not None and page["archived_at"] is None:
            is_error = True
            try:
                validate_schema(args, job_tool.input_schema)
                page_id = page["id"]
                if params.name == "run_page_job":
                    result = await asyncio.to_thread(jobs.enqueue, page_id, args)
                elif params.name == "list_page_jobs":
                    result = {"jobs": await asyncio.to_thread(jobs.list, page_id)}
                elif params.name == "list_page_schedules":
                    result = {"schedules": await asyncio.to_thread(jobs.list_schedules, page_id)}
                elif params.name == "configure_page_webhook" and args["action"] == "test":
                    result = await asyncio.to_thread(
                        webhooks.test,
                        page_id,
                        args["name"],
                        args.get("body"),
                        args.get("delivery_id"),
                    )
                elif params.name == "configure_page_webhook":
                    result = await asyncio.to_thread(
                        webhooks.configure, page_id, args["name"], args["action"]
                    )
                else:
                    operation = {
                        "cancel_page_job": jobs.cancel,
                        "retry_page_job": jobs.retry,
                    }.get(params.name, jobs.inspect)
                    result = await asyncio.to_thread(operation, page_id, args["id"])
            except ValidationError as exc:
                result = {"error": error_document(exc)}
            except PageRuntimeError as exc:
                result = {"error": exc.code}
            else:
                is_error = False
            return CallToolResult(
                isError=is_error,
                content=[TextContent(type="text", text=json.dumps(result))],
            )
        if params.name == "query_page_db" and page["archived_at"] is None:

            def read_page_db():
                redactor = store.page_secret_redactor(page["id"])
                return store.data.query(page["id"], args, redact=redactor.redact)

            async def query():
                worker = asyncio.create_task(asyncio.to_thread(read_page_db))
                try:
                    return (await asyncio.shield(worker))["results"][0]
                except asyncio.CancelledError:
                    await asyncio.gather(worker, return_exceptions=True)
                    raise

            try:
                result = await store.activation.run(page["id"], query)
            except PageDataError as exc:
                result = exc.response()
            except ActivationError as exc:
                result = {"error": str(exc)}
            return CallToolResult(
                isError="error" in result,
                content=[TextContent(type="text", text=json.dumps(result))],
            )
        if params.name == "inspect_page":
            return await inspect_page(page, args)
        if params.name in BUILTIN_TOOL_NAMES:
            own_code_restore = (
                params.name == "restore_version" and args.get("kind") == "code"
            ) and edits_own_page(page)
            if not page["create_mode"] and not own_code_restore:
                return CallToolResult(
                    isError=True,
                    content=[TextContent(type="text", text="forbidden: create mode is off")],
                )
            try:
                _validate_create(params.name, args)
                if params.name == "create_page":
                    (
                        created,
                        digest,
                        existing,
                        note,
                    ) = await anyio.to_thread.run_sync(
                        store.create_page,
                        args["route"],
                        args["title"],
                        args.get("package"),
                        page["id"],
                        args.get("tools"),
                    )
                    result = _with_note(
                        {
                            "page_id": created["id"],
                            "route": created["route"],
                            "digest": digest,
                            "existing": existing,
                        },
                        note,
                    )
                elif params.name == "restore_version":
                    result = await restore_version(page, args)
                else:
                    created, digest, note = await anyio.to_thread.run_sync(
                        store.create_tool, page["id"], args["bundle"], "/bundle", args.get("page")
                    )
                    result = _with_note({**created, "digest": digest}, note)
                    if created.get("page_id", page["id"]) != page["id"]:
                        await notify(created["page_id"])
            except ValidationError as exc:
                return _safe_error(exc)
            # PermissionError is an OSError: catch it first, so create mode off says forbidden
            except (KeyError, TypeError, ValueError, json.JSONDecodeError, PermissionError) as exc:
                return CallToolResult(
                    isError=True, content=[TextContent(type="text", text=str(exc))]
                )
            except OSError:
                return _safe_error(ValidationError("", "atomic page creation", "create_failed"))
            await notify(page["id"])
            return _text(result)
        listed_versions = context.session._connection.state.get(
            f"achilles-tool-versions:{page['id']}", {}
        )
        if params.name not in listed_versions:
            await context.session.send_tool_list_changed()
            return _safe_error(ValidationError("", "list tools again", "tool_changed"))
        try:
            result = await anyio.to_thread.run_sync(
                call_record,
                store,
                page["id"],
                params.name,
                args,
                listed_versions[params.name],
                "agent",
            )
        except ValidationError as exc:
            if exc.code == "conflict" and exc.path == "/version":
                return _safe_error(ValidationError("", "list tools again", "tool_changed"))
            return _safe_error(exc)
        except (PermissionError, TypeError, ValueError, KeyError, json.JSONDecodeError) as exc:
            return CallToolResult(isError=True, content=[TextContent(type="text", text=str(exc))])
        return _text(result)

    server = Server("achilles", on_list_tools=list_tools, on_call_tool=call_tool)
    original_options = server.create_initialization_options
    server.create_initialization_options = lambda **kwargs: original_options(
        notification_options=NotificationOptions(tools_changed=True), **kwargs
    )
    app = server.streamable_http_app(
        streamable_http_path="/", json_response=True, stateless_http=False, host="127.0.0.1"
    )

    @asynccontextmanager
    async def lifespan(_app: Any):
        async with app.router.lifespan_context(app):
            yield

    return app, lifespan, notify
