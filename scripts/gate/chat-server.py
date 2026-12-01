"""Real Zeta whose provider answers by the newest prompt's first word (new-UI gate journeys).

- "stream ...": 30 numbered lines, then "stream done".
- "hold <name> ...": "hold <name> started", then waits until the file
  <ZETA_PROOF_RELEASE_DIR>/<name> exists, then "hold <name> finished". An abort cancels the wait.
- "tool ...": one `read` call on the fixture (it needs approval in ask mode); after its result,
  "tool result ok" or "tool result refused".
- anything else: "reply: <prompt>".
"""

import asyncio
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from proof_home import private_proof_home  # noqa: E402
from tests.support.fake_backend import FakeBackend, ScriptedTurn  # noqa: E402
from zeta.protocol.types import MessageRole, TextContent, ToolCall  # noqa: E402
from zeta.providers.completion import owned_completion  # noqa: E402
from zeta.server.server import ZetaServer  # noqa: E402
from zeta.storage_format import advance  # noqa: E402

RELEASE = Path(os.environ["ZETA_PROOF_RELEASE_DIR"])
FIXTURE = Path(os.environ["ZETA_PROOF_CWD"]) / "fixture.txt"


def latest_prompt(messages) -> str:
    for message in reversed(messages):
        if message.role is MessageRole.USER:
            text = " ".join(b.text for b in message.content if isinstance(b, TextContent)).strip()
            if text:
                return text
    return ""


def scripted_turn(messages, call: int) -> tuple[ScriptedTurn, str | None]:
    """The turn for this provider call, and the release name it waits for (hold only)."""
    last = messages[-1] if messages else None
    if last is not None and last.role is MessageRole.TOOL_RESULT:
        refused = last.tool_result is not None and last.tool_result.is_error
        return ScriptedTurn(
            content=[TextContent("tool result refused" if refused else "tool result ok")]
        ), None
    prompt = latest_prompt(messages)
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
    asyncio.run(main(make_server()))
