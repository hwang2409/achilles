"""Real Zeta whose provider answers by the newest prompt's first word (real-zeta gate journeys).

- "stream ...": 30 numbered lines, then "stream done".
- "hold <name> ...": "hold <name> started", then waits until the file
  <ZETA_PROOF_RELEASE_DIR>/<name> exists, then "hold <name> finished". An abort cancels the wait.
- "tool ...": one `read` call on the fixture (it needs approval in ask mode); after its result,
  "tool result ok" or "tool result refused".
- "build <route> <title>": one `achilles__create_page` call that builds a small React page
  with an `add_book` tool.
- "book <title>": one `achilles__add_book` call. A title "hold-<name>" holds the call before
  it reaches the page tools: the server writes <release dir>/<name>.held and waits for
  <release dir>/<name>.
- "surface fixture", "surface deny", "surface unanswered": synthetic tool surface journey.
- anything else: "reply: <prompt>".
For a held add_book call <name>, the server also writes <name>.left when that call's page binding
leaves, and counts the calls made with no binding in <name>.detached. After the release, it holds
the first history read of the chat named in <name>.session (writes <name>.history.held, waits for
<name>.history) and the history row of the call's reply (writes <name>.row.held, waits for
<name>.row).
"""

import asyncio
import os
import sys
from dataclasses import replace
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from proof_home import private_proof_home  # noqa: E402
from tests.support.fake_backend import FakeBackend, ScriptedTurn  # noqa: E402
from zeta.mcp.server_actor import MCPServerActor  # noqa: E402
from zeta.protocol.types import MessageRole, TextContent, ToolCall  # noqa: E402
from zeta.providers.completion import owned_completion  # noqa: E402
from zeta.runtime.loop.agent import AgentLoop  # noqa: E402
from zeta.server.control import ServeControl  # noqa: E402
from zeta.server.handlers.registry import HANDLERS  # noqa: E402
from zeta.server.protocol import MethodDescriptor  # noqa: E402
from zeta.server.server import ZetaServer  # noqa: E402
from zeta.storage_format import advance  # noqa: E402
from zeta.tools.registry import ToolRegistry  # noqa: E402

RELEASE = Path(os.environ["ZETA_PROOF_RELEASE_DIR"])
FIXTURE = Path(os.environ["ZETA_PROOF_CWD"]) / "fixture.txt"


PAGE_SOURCE = (
    'import { createRoot } from "react-dom/client"; '
    "function Page(){return <main><h1>reading list</h1><p>built by the gate</p></main>} "
    'createRoot(document.getElementById("root")!).render(<Page />);'
)
ADD_BOOK = {
    "format_version": 1,
    "kind": "data_operation",
    "name": "add_book",
    "description": "add a book",
    "input_schema": {
        "type": "object",
        "properties": {"title": {"type": "string"}},
        "required": ["title"],
        "additionalProperties": False,
    },
    "implementation": {
        "operation": "insert",
        "collection": "books",
        "data_schema": {
            "type": "object",
            "properties": {"title": {"type": "string"}},
            "required": ["title"],
            "additionalProperties": False,
        },
    },
}


SURFACE_OUTPUT = "".join(f"synthetic output line {n:02d}\n" for n in range(1, 81))


def surface_result(text, *, error=False, structured=None, full_size=None):
    block = {
        "type": "text",
        "text": text,
        "truncated": full_size is not None,
        "full_size": full_size if full_size is not None else len(text.encode()),
    }
    return {"content": [block] if text else [], "isError": error, "structuredContent": structured}


# The public call arguments and results must contain only synthetic display data.
SURFACE_TOOLS = {
    "surface-running": (
        "bash",
        {
            "cwd": "release",
            "command": "printf 'live output started\\n'; "
            "for ((i=0;i<300;i++)); do "
            "if [ -e surface-running ]; then printf 'live output finished\\n'; exit 0; fi; "
            "sleep 0.1; done; exit 1",
        },
        None,
    ),
    "surface-denied": ("read", {"path": "fixture.txt"}, None),
    "surface-unanswered": ("read", {"path": "fixture.txt"}, None),
    "surface-read": ("read", {"path": "fixture.txt"}, surface_result("synthetic fixture\n")),
    "surface-edit": (
        "edit",
        {
            "path": "surface.ts",
            "edits": [
                {"old_string": f"old-{letter}\n", "new_string": f"new-{letter}\n"}
                for letter in "ab"
            ],
        },
        surface_result("edited surface.ts"),
    ),
    "surface-bash-0": (
        "bash",
        {"command": "printf synthetic-output"},
        surface_result(
            f"stdout:\n{SURFACE_OUTPUT}\nstderr:\n",
            structured={
                "stdout": SURFACE_OUTPUT,
                "stderr": "",
                "exit_code": 0,
                "stdout_truncated": True,
            },
            full_size=4096,
        ),
    ),
    "surface-bash-1": (
        "bash",
        {"command": "synthetic-check --fail"},
        surface_result(
            "stdout:\n\nstderr:\nsynthetic check failed\n",
            error=True,
            structured={"stdout": "", "stderr": "synthetic check failed\n", "exit_code": 1},
        ),
    ),
    "surface-bash-unknown": (
        "bash",
        {"command": "synthetic-check --unknown"},
        surface_result("process ended before an exit status was reported", error=True),
    ),
    "surface-search": (
        "search",
        {"pattern": "new-[ab]", "path": "surface.ts"},
        surface_result("surface.ts:4:new-a\nsurface.ts:19:new-b\n"),
    ),
    "surface-fetch": (
        "fetch",
        {"url": "https://tool-fixture.invalid/reference"},
        surface_result("synthetic reference response"),
    ),
    "surface-mcp": (
        "fixture__lookup",
        {"query": "synthetic record"},
        surface_result(
            "Synthetic record", structured={"title": "Synthetic record", "status": "ready"}
        ),
    ),
    "surface-empty": ("fixture__ack", {}, surface_result("")),
    "surface-precheck-a": ("fixture__ack", {}, surface_result("")),
    "surface-precheck-b": ("fixture__ack", {}, surface_result("")),
}


def surface_call(id):
    return ToolCall(id, *SURFACE_TOOLS[id][:2])


def watch_surface_tools() -> None:
    execute, run_handler = ToolRegistry.execute, ToolRegistry._run_tool_handler
    grace_deadline = ServeControl._grace_deadline
    refused = surface_result("unexpected synthetic tool input", error=True)

    async def controlled(registry, call, **kwargs):
        if not call.id.startswith("surface-"):
            return await execute(registry, call, **kwargs)
        fixture = SURFACE_TOOLS.get(call.id)
        if fixture is None or call != surface_call(call.id):
            return refused
        if call.id == "surface-running":
            # Resolve the one live call privately; the displayed cwd stays synthetic.
            result = await execute(
                registry, replace(call, arguments={**call.arguments, "cwd": str(RELEASE)}), **kwargs
            )
            if isinstance(structured := result.get("structuredContent"), dict):
                structured.pop("cwd_after", None)
            return result
        if fixture[2] is None:
            return await execute(registry, call, **kwargs)
        return fixture[2]

    async def guarded_handler(registry, call, *args, **kwargs):
        # Approval is real; an accidental Allow must not run the approval fixture on disk.
        if call.id in ("surface-denied", "surface-unanswered"):
            return refused
        return await run_handler(registry, call, *args, **kwargs)

    async def fixture_deadline(control):
        if not any(
            request["tool_call"]["id"] == "surface-unanswered"
            for request in control.pending_approvals_now()
        ):
            await grace_deadline(control)

    ToolRegistry.execute = controlled
    ToolRegistry._run_tool_handler = guarded_handler
    ServeControl._grace_deadline = fixture_deadline


def surface_turn(messages, prompt) -> ScriptedTurn:
    # The provider can be recreated on resume. Derive the phase from this turn's messages.
    phase = 0
    for message in reversed(messages):
        if message.role is MessageRole.USER:
            break
        phase += message.role is MessageRole.ASSISTANT
    if prompt == "surface fixture":
        phases = (
            ("Inspecting synthetic sources.", ("surface-read", "surface-edit")),
            (
                "Checking synthetic commands.",
                ("surface-bash-0", "surface-bash-1", "surface-bash-unknown"),
            ),
            (
                "Looking up synthetic references.",
                ("surface-search", "surface-fetch", "surface-mcp", "surface-empty"),
            ),
        )
        if phase < len(phases):
            text, ids = phases[phase]
            return ScriptedTurn(
                content=[TextContent(text)],
                tool_calls=[surface_call(id) for id in ids],
            )
        if phase == len(phases):
            return ScriptedTurn(
                content=[TextContent("Streaming synthetic output.")],
                tool_calls=[surface_call("surface-running")],
            )
        return ScriptedTurn(
            content=[
                TextContent(
                    "Synthetic tool surface complete.\n\n"
                    + "\n\n".join(f"Synthetic checkpoint {n:02d}." for n in range(1, 61))
                )
            ]
        )
    if phase == 0 and prompt == "surface deny":
        return ScriptedTurn(
            tool_calls=[surface_call(id) for id in ("surface-precheck-a", "surface-precheck-b")]
        )
    if phase == (1 if prompt == "surface deny" else 0):
        return ScriptedTurn(
            tool_calls=[
                surface_call("surface-denied" if prompt == "surface deny" else "surface-unanswered")
            ]
        )
    return ScriptedTurn(content=[TextContent("Synthetic approval settled.")])


def latest_prompt(messages) -> str:
    for message in reversed(messages):
        if message.role is MessageRole.USER:
            text = " ".join(b.text for b in message.content if isinstance(b, TextContent)).strip()
            if text:
                return text
    return ""


def scripted_turn(messages, call: int) -> tuple[ScriptedTurn, str | None]:
    """The turn for this provider call, and the release name it waits for (hold only)."""
    prompt = latest_prompt(messages)
    if prompt in ("surface fixture", "surface deny", "surface unanswered"):
        return surface_turn(messages, prompt), None
    last = messages[-1] if messages else None
    if last is not None and last.role is MessageRole.TOOL_RESULT:
        refused = last.tool_result is not None and last.tool_result.is_error
        return ScriptedTurn(
            content=[TextContent("tool result refused" if refused else "tool result ok")]
        ), None
    word, _, rest = prompt.partition(" ")
    if word == "stream":
        lines = [TextContent(f"stream line {index:02d}\n") for index in range(30)]
        return ScriptedTurn(content=[*lines, TextContent("stream done")], delay=0.05), None
    if word == "hold":
        name = rest.split(" ", 1)[0]
        return ScriptedTurn(
            content=[TextContent(f"hold {name} started"), TextContent(f" · hold {name} finished")]
        ), name
    if word == "tool":
        read = ToolCall(f"gate-read-{call}", "read", {"path": str(FIXTURE)})
        return ScriptedTurn(content=[TextContent("tool asked")], tool_calls=[read]), None
    if word == "build":
        route, _, title = rest.partition(" ")
        package = {"source": PAGE_SOURCE, "dependencies": {}}
        create = ToolCall(
            f"gate-build-{call}",
            "achilles__create_page",
            {"route": route, "title": title, "package": package, "tools": [ADD_BOOK]},
        )
        return ScriptedTurn(tool_calls=[create]), None
    if word == "book":
        add = ToolCall(f"gate-book-{call}", "achilles__add_book", {"title": rest})
        return ScriptedTurn(tool_calls=[add]), None
    return ScriptedTurn(content=[TextContent(f"reply: {prompt}")]), None


class PromptBackend(FakeBackend):
    def __init__(self):
        super().__init__([])

    @owned_completion
    async def complete(self, messages, tool_schemas):
        turn, held = scripted_turn(messages, len(self.calls))
        self.calls.append((list(messages), list(tool_schemas)))
        updates = 0
        async for event in FakeBackend.complete.__wrapped__(
            FakeBackend([turn]), messages, tool_schemas
        ):
            if held and event.type.name == "MESSAGE_UPDATE":
                updates += 1
                if updates == 2:
                    for _ in range(600):
                        if (RELEASE / held).exists():
                            break
                        await asyncio.sleep(0.2)
            yield event


def held_name(tool_name: str, arguments) -> str | None:
    title = arguments.get("title") if tool_name == "add_book" else None
    held = isinstance(title, str) and title.startswith("hold-")
    return title.removeprefix("hold-") if held else None


async def hold(name: str) -> None:
    """Writes <name>.held, then waits (30 s at most) for the release file <name>, else fails."""
    (RELEASE / f"{name}.held").touch()
    for _ in range(300):
        if (RELEASE / name).exists():
            return
        await asyncio.sleep(0.1)
    raise RuntimeError(f"{name} release timed out after 30 seconds")


def watch_page_tools() -> None:
    """The release-file holds and marks for page tool calls (see the module doc)."""
    call_tool, handle_call, suspend = (
        MCPServerActor.call_tool,
        MCPServerActor._handle_call,
        MCPServerActor.suspend,
    )
    append_reply = AgentLoop._append_turn_message_with_approvals
    held_actors: dict[str, MCPServerActor] = {}
    # the held call's name once released: its chat's next history read and its reply row hold once
    armed: dict[str, str] = {}

    async def held_call_tool(actor, tool_name, arguments, *args, **kwargs):
        # announced to the page (tool_start), not yet at the page tools: the gate reloads here
        if name := held_name(tool_name, arguments):
            held_actors[name] = actor
            await hold(name)
            session = RELEASE / f"{name}.session"
            if session.exists():
                armed["history"] = armed["row"] = name
                armed["session"] = session.read_text().strip()
        return await call_tool(actor, tool_name, arguments, *args, **kwargs)

    def marked_handle_call(actor, request):
        name = held_name(request.tool_name, request.arguments)
        if name and actor._binding_detached:
            count = RELEASE / f"{name}.detached"
            count.write_text(str(int(count.read_text()) + 1 if count.exists() else 1))
        handle_call(actor, request)

    async def marked_suspend(actor, *args, **kwargs):
        await suspend(actor, *args, **kwargs)
        for name, held in held_actors.items():
            if held is actor:
                (RELEASE / f"{name}.left").touch()

    def held_history(original):
        async def handler(client, request_id, params, controller):
            # the reloaded page's first history read waits while the reply is published, rowless
            if "history" in armed and params.get("session_id") == armed.get("session"):
                await hold(f"{armed.pop('history')}.history")
            return await original(client, request_id, params, controller)

        return handler

    async def held_append_reply(loop, message, *args, **kwargs):
        # zeta publishes assistant_message before it writes the reply's row: hold that row write
        texts = [block.text for block in message.content if isinstance(block, TextContent)]
        if "row" in armed and "tool result ok" in texts:
            await hold(f"{armed.pop('row')}.row")
        return await append_reply(loop, message, *args, **kwargs)

    MCPServerActor.call_tool = held_call_tool
    MCPServerActor._handle_call = marked_handle_call
    MCPServerActor.suspend = marked_suspend
    AgentLoop._append_turn_message_with_approvals = held_append_reply
    for method in (
        MethodDescriptor.SESSION_HISTORY,
        MethodDescriptor.SESSION_HISTORY_AND_SUBSCRIBE,
    ):
        HANDLERS[method] = held_history(HANDLERS[method])


def make_server() -> ZetaServer:
    home = private_proof_home()
    advance(home, expected_epoch=0)
    return ZetaServer(
        home=home,
        cwd=Path(os.environ["ZETA_PROOF_SERVE_CWD"]),
        ws_port=0,
        ws_discovery=os.environ["ZETA_PROOF_DISCOVERY"],
        ws_origins=(os.environ["ZETA_PROOF_ORIGIN"],),
        provider="codex",
        auto_memory=False,
        backend_factory=lambda _provider, model, _home: (PromptBackend(), model or "offline"),
    )


async def main(server: ZetaServer) -> None:
    await server.start()
    try:
        await server.serve_forever()
    finally:
        await server.close()


if __name__ == "__main__":
    watch_page_tools()
    watch_surface_tools()
    asyncio.run(main(make_server()))
