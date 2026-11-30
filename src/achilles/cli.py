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
        from .web import approval_mode, create_app

        approval_mode()
        import uvicorn

        host = "127.0.0.1" if args.host == "localhost" else args.host
        uvicorn.run(create_app(bind_host=host), host=host, port=args.port)
