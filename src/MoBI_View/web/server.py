"""WebSocket server for MoBI-View real-time data streaming.

This module provides WebSocket connection handling, static file serving
via the websockets process_request hook, and the `run_server` entry
point that orchestrates the broadcaster and server lifecycle.
"""

import asyncio
import functools
import json
import logging
import mimetypes
import pathlib
import signal
import types
from collections.abc import Callable
from urllib import parse

from websockets import datastructures, http11
from websockets.asyncio import server

from MoBI_View.core import discovery
from MoBI_View.presenters import main_app_presenter
from MoBI_View.web import broadcaster

logger = logging.getLogger("MoBI-View.web.server")

STATIC_DIR = pathlib.Path(__file__).resolve().parent / "static"

# Windows fills Python's MIME table from the registry, where a stray entry can
# map .js to text/plain; browsers refuse module scripts and stylesheets served
# with the wrong type, so the page's own file types are fixed here.
STATIC_CONTENT_TYPES = {
    ".css": "text/css",
    ".html": "text/html",
    ".js": "text/javascript",
}


async def ws_handler(
    websocket: server.ServerConnection,
    active_broadcaster: broadcaster.Broadcaster,
    presenter: main_app_presenter.MainAppPresenter,
) -> None:
    """Handle a WebSocket client connection.

    Registers the client with the broadcaster, sends it the names of the
    streams already being polled, listens for incoming messages, and removes
    the client on disconnect. The names arrive in a `discover_result` message
    so that the client can list streams that have not sent samples yet, such
    as those found at startup.

    Args:
        websocket: The WebSocket connection.
        active_broadcaster: The Broadcaster instance managing clients.
        presenter: The MainAppPresenter providing data and inlets.
    """
    active_broadcaster.add_client(websocket)
    try:
        await websocket.send(
            json.dumps(
                {
                    "type": "discover_result",
                    "streams": [
                        inlet.stream_name for inlet in list(presenter.data_inlets)
                    ],
                }
            )
        )
        async for raw_message in websocket:
            await _handle_message(raw_message, websocket, presenter)
    finally:
        active_broadcaster.remove_client(websocket)


async def _handle_message(
    raw_message: str | bytes,
    websocket: server.ServerConnection,
    presenter: main_app_presenter.MainAppPresenter,
) -> None:
    """Parse and dispatch a single client message.

    Currently supports only the `discover` command. As the number of
    supported commands grows, this function should be refactored to use a
    dispatch table (e.g. `handlers = {"discover": _handle_discover}`)
    instead of explicit `if/else` branching.

    Args:
        raw_message: The raw message received from the WebSocket.
        websocket: The WebSocket connection for sending responses.
        presenter: The MainAppPresenter for stream management.
    """
    try:
        data = json.loads(raw_message)
    except (json.JSONDecodeError, TypeError, UnicodeDecodeError, RecursionError):
        logger.warning("Received invalid JSON")
        return

    if not isinstance(data, dict):
        logger.warning("Expected JSON object, got %s", type(data).__name__)
        return

    command = data.get("command")
    if command == "discover":
        await _handle_discover(websocket, presenter)
    else:
        logger.warning("Unknown command: %s", command)


async def _handle_discover(
    websocket: server.ServerConnection,
    presenter: main_app_presenter.MainAppPresenter,
) -> None:
    """Run stream discovery and send results to the requesting client.

    Discovery deduplicates against a copy of the presenter's inlets, because
    polling, on the broadcaster's thread, removes the inlets of lost streams.

    Args:
        websocket: The WebSocket connection to send the result to.
        presenter: The MainAppPresenter managing data inlets.
    """
    new_inlets = discovery.discover_and_create_inlets(
        existing_inlets=list(presenter.data_inlets),
    )
    presenter.data_inlets.extend(new_inlets)
    stream_names = [inlet.stream_name for inlet in new_inlets]
    response = json.dumps(
        {
            "type": "discover_result",
            "streams": stream_names,
        }
    )
    await websocket.send(response)
    logger.info("Discover: found %d new stream(s)", len(new_inlets))


async def process_request(
    connection: server.ServerConnection,
    request: http11.Request,
) -> http11.Response | None:
    """Serve static files or pass through to WebSocket upgrade.

    Intercepts HTTP requests before the WebSocket handshake. Requests with
    an ``Upgrade: websocket`` header proceed to ws_handler. All other
    requests are resolved against the static directory.

    Args:
        connection: The server connection being handled.
        request: The incoming HTTP request.

    Returns:
        A Response for static file requests, or None for WebSocket upgrades.
    """
    if _is_websocket_upgrade(request):
        return None
    return _serve_static_file(request.path)


def _is_websocket_upgrade(request: http11.Request) -> bool:
    """Check whether the request is a WebSocket upgrade."""
    return request.headers.get("Upgrade", "").lower() == "websocket"


def _serve_static_file(request_path: str) -> http11.Response:
    """Resolve a URL path to a file in the static directory.

    Decodes percent-encoded characters, normalises the path, and verifies
    the result stays within STATIC_DIR before reading.

    Two safety checks are applied in order:
        1. Path containment - if the resolved path escapes STATIC_DIR
           (e.g. via ``../`` traversal), returns HTTP 403 Forbidden.
        2. File existence - if the path is inside STATIC_DIR but does
           not point to an existing file, returns HTTP 404 Not Found.

    The page's own file types get the content types in STATIC_CONTENT_TYPES;
    others are guessed from the file extension.

    Args:
        request_path: The URL path from the HTTP request.

    Returns:
        An HTTP 200 response with file contents on success,
        HTTP 403 Forbidden if the path escapes the static directory,
        or HTTP 404 Not Found if the file does not exist.
    """
    decoded = parse.unquote(request_path)
    if decoded in ("", "/"):
        decoded = "/index.html"
    relative = decoded.lstrip("/")
    resolved = (STATIC_DIR / relative).resolve()
    if not _is_within_static_dir(resolved):
        return _error_response(403, "Forbidden")
    if not resolved.is_file():
        return _error_response(404, "Not Found")
    content_type = (
        STATIC_CONTENT_TYPES.get(resolved.suffix.lower())
        or mimetypes.guess_type(str(resolved))[0]
        or "application/octet-stream"
    )
    body = resolved.read_bytes()
    headers = datastructures.Headers([("Content-Type", content_type)])
    return http11.Response(200, "OK", headers, body)


def _is_within_static_dir(resolved_path: pathlib.Path) -> bool:
    """Verify the resolved path is within the static directory."""
    try:
        resolved_path.relative_to(STATIC_DIR)
        return True
    except ValueError:
        return False


def _error_response(status_code: int, reason: str) -> http11.Response:
    """Build a plain-text HTTP error response."""
    headers = datastructures.Headers([("Content-Type", "text/plain")])
    return http11.Response(status_code, reason, headers, reason.encode())


def run_server(
    presenter: main_app_presenter.MainAppPresenter,
    host: str = "localhost",
    port: int = 8765,
) -> None:
    """Entry point that starts the server runtime from synchronous code.

    This function bridges the synchronous application startup path
    (`main()`) into the async server lifecycle by running
    `_run_server_async` in a fresh event loop.

    The async lifecycle handles broadcaster startup, WebSocket server
    startup, HTTP static-file routing via `process_request`, and
    graceful shutdown on SIGINT/SIGTERM.

    Port 8765 is conventional for WebSocket development servers,
    used by the `websockets` library examples and tutorials.

    Args:
        presenter: The MainAppPresenter providing stream data.
        host: The hostname to bind to.
        port: The port to listen on.
    """
    asyncio.run(_run_server_async(presenter, host, port))


async def _run_server_async(
    presenter: main_app_presenter.MainAppPresenter,
    host: str,
    port: int,
) -> None:
    """Starts and manages the async WebSocket server lifecycle.

    This initializes the Broadcaster's background polling thread and
    starts the WebSocket server on the specified host and port. It acts
    as the main router, serving static files for plain HTTP requests
    and directing WebSocket connections to the streaming handler.

    The server runs continuously until it receives a shutdown signal
    (SIGINT/SIGTERM), ensuring a graceful teardown of the broadcaster.

    Args:
        presenter: The MainAppPresenter providing stream data.
        host: The hostname to bind to.
        port: The port to listen on.
    """
    active_broadcaster = broadcaster.Broadcaster(presenter)
    active_broadcaster.start()

    stop_event = asyncio.Event()
    restore_signals = _register_shutdown_signals(stop_event)

    handler = functools.partial(
        ws_handler,
        active_broadcaster=active_broadcaster,
        presenter=presenter,
    )

    try:
        async with server.serve(
            handler,
            host,
            port,
            process_request=process_request,
        ):
            logger.info("Server listening on ws://%s:%d", host, port)
            await stop_event.wait()
    finally:
        restore_signals()
        active_broadcaster.stop()
        logger.info("Server shut down")


def _register_shutdown_signals(stop_event: asyncio.Event) -> Callable[[], None]:
    """Register SIGINT and SIGTERM to set the stop event.

    Windows event loops cannot watch signals, so there plain signal handlers
    ask the loop to set the event instead; Ctrl+C arrives as SIGINT. The
    returned function puts back the handlers they replaced. Elsewhere the loop
    removes its own handlers when it closes, and the function does nothing.

    Args:
        stop_event: The asyncio event to set when a signal is received.

    Returns:
        A function that restores the signal handlers replaced on Windows.
    """
    loop = asyncio.get_running_loop()
    signals = (signal.SIGINT, signal.SIGTERM)
    try:
        for sig in signals:
            loop.add_signal_handler(sig, stop_event.set)
    except NotImplementedError:
        pass
    else:
        return lambda: None

    def request_stop(_signum: int, _frame: types.FrameType | None) -> None:
        # Python runs this between steps of the loop's own thread, so the event
        # is set from a scheduled callback rather than in the middle of one.
        loop.call_soon_threadsafe(stop_event.set)

    previous = {sig: signal.signal(sig, request_stop) for sig in signals}

    def restore() -> None:
        for sig, handler in previous.items():
            signal.signal(sig, handler)

    return restore
