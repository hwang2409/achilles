"""Synthetic provider and relay network adapters for the real Zeta CLI child."""

import json
import os
from functools import partial
from pathlib import Path
from unittest.mock import patch

import httpx
from tests.support.fake_backend import FakeBackend, ScriptedTurn
from zeta.cli.main import main
from zeta.protocol.types import TextContent, ToolCall
from zeta.relay.bridge import RelayBridge
from zeta.server import ZetaServer


class LocalRelay(httpx.AsyncHTTPTransport):
    def __init__(self, endpoint):
        super().__init__(trust_env=False)
        self.endpoint = httpx.URL(endpoint)

    async def handle_async_request(self, request):
        request.url = self.endpoint.copy_with(raw_path=request.url.raw_path)
        return await super().handle_async_request(request)


class ScriptedProvider(FakeBackend):
    def complete(self, messages, tool_schemas, *, control):
        script = Path(os.environ["ZETA_HOME"]) / "fixture-turns.json"
        turn, *rest = json.loads(script.read_text())
        script.write_text(json.dumps(rest))
        self.turns.append(
            ScriptedTurn(
                content=[TextContent(turn["text"])] if "text" in turn else [],
                tool_calls=[ToolCall(f"call-{len(self.turns)}", turn["tool"], turn["args"])]
                if "tool" in turn
                else [],
                delay=turn.get("delay", 0),
            )
        )
        return super().complete(messages, tool_schemas, control=control)


def run(root, relay):
    assert Path(__import__("zeta").__file__).resolve().is_relative_to(Path(root).resolve())
    os.environ["ZETA_TEST_SCRIPTED_PROVIDER"] = "1"

    def server(**kwargs):
        kwargs["backend_factory"] = lambda *_: (ScriptedProvider([]), kwargs["model"])
        kwargs["auto_memory"] = False
        return ZetaServer(**kwargs)

    with (
        patch("zeta.server.ZetaServer", server),
        patch(
            "zeta.runtime.loop.relay.RelayBridge", partial(RelayBridge, transport=LocalRelay(relay))
        ),
    ):
        return main()
