from __future__ import annotations

import argparse

from . import __version__


def main() -> None:
    parser = argparse.ArgumentParser(prog="achilles")
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    subparsers = parser.add_subparsers(dest="command")
    serve = subparsers.add_parser("serve")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", default=5190, type=int)
    args = parser.parse_args()
    if args.command == "serve":
        from .hosted_identity import HostedIdentityGate
        from .web import approval_mode, create_app

        approval_mode()
        import uvicorn

        host = "127.0.0.1" if args.host == "localhost" else args.host
        app = create_app(bind_host=host)
        # the lifespan holds this lock; checking first turns the traceback into one line
        try:
            with app.app.state.store.serve_lock():
                pass
        except RuntimeError as error:
            raise SystemExit(f"achilles: {error}") from None
        if isinstance(app, HostedIdentityGate):
            # The gate needs the actual TCP peer, never Uvicorn's forwarded client.
            uvicorn.run(app, host=host, port=args.port, proxy_headers=False, server_header=False)
        else:
            uvicorn.run(app, host=host, port=args.port)
