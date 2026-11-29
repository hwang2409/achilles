"""Real Zeta with an offline provider that answers every turn with one synthetic reply."""

import asyncio
import os
from pathlib import Path

from proof_home import private_proof_home
from tests.support.fake_backend import FakeBackend, ScriptedTurn
from zeta.protocol.types import TextContent
from zeta.server.server import ZetaServer
from zeta.storage_format import advance


def make_server() -> ZetaServer:
    home = private_proof_home()
    advance(home, expected_epoch=0)
    return ZetaServer(
        home=home,
        cwd=Path(os.environ["ZETA_PROOF_CWD"]),
        ws_port=0,
        ws_discovery=os.environ["ZETA_PROOF_DISCOVERY"],
        ws_origins=(os.environ["ZETA_PROOF_ORIGIN"],),
        provider="codex",
        auto_memory=False,
        backend_factory=lambda _provider, model, _home: (
            FakeBackend([ScriptedTurn(content=[TextContent("fixture reply")])]),
            model or "offline",
        ),
    )


async def main(server: ZetaServer) -> None:
    await server.start()
    try:
        await server.serve_forever()
    finally:
        await server.close()


if __name__ == "__main__":
    asyncio.run(main(make_server()))
