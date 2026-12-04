#!/usr/bin/env python3
"""Loopback TCP forwarder for Remote Vault MCP.

Gemini.app only accepts HTTP MCP servers whose URL is loopback, while the service
listens on the WireGuard address. This relays raw bytes from 127.0.0.1:LISTEN_PORT to
the service and nothing else: no TLS, no header rewriting, no token handling. Callers
still send their own Authorization header and the service still enforces it.
"""
import asyncio
import os
import signal
import sys

LISTEN_HOST = "127.0.0.1"
LISTEN_PORT = int(os.environ.get("VAULT_MCP_LOOPBACK_PORT", "18765"))
UPSTREAM_HOST = os.environ.get("VAULT_MCP_UPSTREAM_HOST", "10.44.0.10")
UPSTREAM_PORT = int(os.environ.get("VAULT_MCP_UPSTREAM_PORT", "8765"))
CONNECT_TIMEOUT_S = 5.0


async def pump(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while chunk := await reader.read(65536):
            writer.write(chunk)
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def handle(client_r: asyncio.StreamReader, client_w: asyncio.StreamWriter) -> None:
    try:
        up_r, up_w = await asyncio.wait_for(
            asyncio.open_connection(UPSTREAM_HOST, UPSTREAM_PORT), CONNECT_TIMEOUT_S
        )
    except (OSError, asyncio.TimeoutError) as exc:
        print(f"upstream unreachable: {type(exc).__name__}", file=sys.stderr, flush=True)
        client_w.close()
        return
    await asyncio.gather(pump(client_r, up_w), pump(up_r, client_w))


async def main() -> None:
    server = await asyncio.start_server(handle, LISTEN_HOST, LISTEN_PORT)
    print(f"forwarding {LISTEN_HOST}:{LISTEN_PORT} -> {UPSTREAM_HOST}:{UPSTREAM_PORT}", flush=True)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    async with server:
        await stop.wait()


if __name__ == "__main__":
    asyncio.run(main())
