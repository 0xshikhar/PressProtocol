"""
Framework middleware for verifying incoming PressProtocol payloads in FastAPI/Starlette (ASGI),
Flask (WSGI), and Django applications using RFC 8032 Ed25519 signature protocol v2.
"""

from __future__ import annotations

import io
import json
from typing import Any, Awaitable, Callable, Dict, Iterable, List, Mapping, Optional, Tuple

from .protocol import verify_publication

DEFAULT_VERIFY_METHODS = ("POST", "PUT", "PATCH")
DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024


class AuthorClaim(dict):
    """Verified author claim supporting both dict indexing and attribute access."""

    def __getattr__(self, name: str) -> Any:
        try:
            return self[name]
        except KeyError as exc:
            raise AttributeError(name) from exc


def _normalize_headers(raw_headers: Iterable[Tuple[bytes, bytes]]) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for k, v in raw_headers:
        out[k.decode("latin-1").lower()] = v.decode("latin-1")
    return out


def _normalize_wsgi_headers(environ: Mapping[str, Any]) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for k, v in environ.items():
        if k.startswith("HTTP_") and isinstance(v, str):
            out[k[5:].lower().replace("_", "-")] = v
    if isinstance(environ.get("CONTENT_TYPE"), str):
        out["content-type"] = environ["CONTENT_TYPE"]
    return out


def _parse_tags(raw: Any) -> List[str]:
    if isinstance(raw, list):
        return [str(t) for t in raw]
    if isinstance(raw, str):
        return [t.strip() for t in raw.split(",") if t.strip()]
    return []


def verify_request_payload(
    body_bytes: bytes,
    headers: Mapping[str, str],
) -> Tuple[Dict[str, Any], Optional[AuthorClaim]]:
    """
    Verifies a PressProtocol article payload from JSON body and/or X-PressProtocol-* headers.
    Returns (verification_dict, AuthorClaim | None).
    """
    payload: Dict[str, Any] = {}
    if body_bytes:
        try:
            decoded = json.loads(body_bytes.decode("utf-8"))
            if isinstance(decoded, dict):
                payload = decoded
        except (UnicodeDecodeError, json.JSONDecodeError):
            payload = {}

    publisher = payload.get("publisher") if isinstance(payload.get("publisher"), dict) else {}

    title = str(headers.get("x-pressprotocol-title") or payload.get("title") or "")
    tags = (
        _parse_tags(headers["x-pressprotocol-tags"])
        if "x-pressprotocol-tags" in headers
        else _parse_tags(payload.get("tags"))
    )
    timestamp = headers.get("x-pressprotocol-timestamp") or payload.get("timestamp") or payload.get("createdAt")
    content = payload.get("content") if isinstance(payload.get("content"), str) else None
    if content is None and body_bytes and not payload:
        try:
            content = body_bytes.decode("utf-8")
        except UnicodeDecodeError:
            content = None

    public_key = (
        headers.get("x-pressprotocol-public-key")
        or publisher.get("publicKey")
        or publisher.get("pubkey")
        or payload.get("publicKey")
        or payload.get("public_key")
    )
    signature = (
        headers.get("x-pressprotocol-signature")
        or publisher.get("signature")
        or payload.get("signature")
    )
    raw_version = (
        headers.get("x-pressprotocol-sig-version")
        or publisher.get("sigVersion")
        or payload.get("sigVersion")
    )
    sig_version = int(raw_version) if str(raw_version or "").isdigit() else None

    result = verify_publication(
        title=title,
        tags=tags,
        timestamp=str(timestamp) if timestamp is not None else None,
        content=content,
        public_key=str(public_key) if public_key is not None else None,
        signature=str(signature) if signature is not None else None,
        sig_version=sig_version,
    )

    if result["isValid"] and public_key:
        claim = AuthorClaim(
            public_key=str(public_key),
            signature=str(signature),
            status=result["status"],
            version=result["version"],
            verified=True,
        )
        return result, claim

    return result, None


class PressProtocolASGIMiddleware:
    """ASGI middleware compatible with FastAPI and Starlette (populates request.state.author)."""

    def __init__(
        self,
        app: Callable[[Dict[str, Any], Callable[[], Awaitable[Dict[str, Any]]], Callable[[Dict[str, Any]], Awaitable[None]]], Awaitable[None]],
        *,
        require_valid: bool = False,
        verify_methods: Iterable[str] = DEFAULT_VERIFY_METHODS,
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
    ) -> None:
        self.app = app
        self.require_valid = require_valid
        self.verify_methods = {m.upper() for m in verify_methods}
        self.max_body_bytes = max_body_bytes

    async def __call__(
        self,
        scope: Dict[str, Any],
        receive: Callable[[], Awaitable[Dict[str, Any]]],
        send: Callable[[Dict[str, Any]], Awaitable[None]],
    ) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method", "GET")).upper()
        state = scope.setdefault("state", {})

        if method not in self.verify_methods:
            state.setdefault("author", None)
            await self.app(scope, receive, send)
            return

        chunks: List[bytes] = []
        total = 0
        more_body = True
        while more_body:
            message = await receive()
            if message.get("type") != "http.request":
                break
            chunk = message.get("body", b"")
            total += len(chunk)
            if total > self.max_body_bytes:
                await self._send_json(send, 413, {"error": "Payload exceeds max verification body size"})
                return
            chunks.append(chunk)
            more_body = bool(message.get("more_body", False))

        body = b"".join(chunks)
        headers = _normalize_headers(scope.get("headers", []))
        verification, claim = verify_request_payload(body, headers)

        state["pressprotocol"] = verification
        state["author"] = claim

        if self.require_valid and not verification["isValid"]:
            await self._send_json(
                send,
                401,
                {
                    "error": "PressProtocol signature verification failed",
                    "status": verification["status"],
                },
            )
            return

        sent_body = False

        async def replay_receive() -> Dict[str, Any]:
            nonlocal sent_body
            if not sent_body:
                sent_body = True
                return {"type": "http.request", "body": body, "more_body": False}
            return {"type": "http.disconnect"}

        async def send_with_status(message: Dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                resp_headers = list(message.get("headers", []))
                resp_headers.append((b"x-pressprotocol-status", verification["status"].encode("ascii")))
                message = {**message, "headers": resp_headers}
            await send(message)

        await self.app(scope, replay_receive, send_with_status)

    @staticmethod
    async def _send_json(
        send: Callable[[Dict[str, Any]], Awaitable[None]],
        status: int,
        payload: Dict[str, Any],
    ) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(encoded)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": encoded, "more_body": False})


class PressProtocolWSGIMiddleware:
    """WSGI middleware compatible with Flask, Gunicorn, and standard WSGI apps."""

    def __init__(
        self,
        app: Callable[[Dict[str, Any], Callable[..., Any]], Iterable[bytes]],
        *,
        require_valid: bool = False,
        verify_methods: Iterable[str] = DEFAULT_VERIFY_METHODS,
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
    ) -> None:
        self.app = app
        self.require_valid = require_valid
        self.verify_methods = {m.upper() for m in verify_methods}
        self.max_body_bytes = max_body_bytes

    def __call__(self, environ: Dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        method = str(environ.get("REQUEST_METHOD", "GET")).upper()
        if method not in self.verify_methods:
            environ.setdefault("pressprotocol.author", None)
            return self.app(environ, start_response)

        try:
            content_length = int(environ.get("CONTENT_LENGTH") or "0")
        except ValueError:
            content_length = 0

        if content_length > self.max_body_bytes:
            payload = json.dumps({"error": "Payload exceeds max verification body size"}).encode("utf-8")
            start_response(
                "413 Payload Too Large",
                [("Content-Type", "application/json"), ("Content-Length", str(len(payload)))],
            )
            return [payload]

        stream = environ.get("wsgi.input")
        body = stream.read(content_length) if stream and content_length > 0 else (stream.read(self.max_body_bytes + 1) if stream else b"")
        if len(body) > self.max_body_bytes:
            payload = json.dumps({"error": "Payload exceeds max verification body size"}).encode("utf-8")
            start_response(
                "413 Payload Too Large",
                [("Content-Type", "application/json"), ("Content-Length", str(len(payload)))],
            )
            return [payload]

        environ["wsgi.input"] = io.BytesIO(body)
        environ["CONTENT_LENGTH"] = str(len(body))

        headers = _normalize_wsgi_headers(environ)
        verification, claim = verify_request_payload(body, headers)
        environ["pressprotocol.verification"] = verification
        environ["pressprotocol.author"] = claim

        if self.require_valid and not verification["isValid"]:
            payload = json.dumps(
                {"error": "PressProtocol signature verification failed", "status": verification["status"]}
            ).encode("utf-8")
            start_response(
                "401 Unauthorized",
                [("Content-Type", "application/json"), ("Content-Length", str(len(payload)))],
            )
            return [payload]

        def wrapped_start_response(status: str, resp_headers: List[Tuple[str, str]], exc_info: Any = None) -> Any:
            updated = list(resp_headers) + [("X-PressProtocol-Status", verification["status"])]
            return start_response(status, updated, exc_info)

        return self.app(environ, wrapped_start_response)


class PressProtocolDjangoMiddleware:
    """Django-compatible middleware hook verifying incoming payloads."""

    def __init__(
        self,
        get_response: Callable[[Any], Any],
        *,
        require_valid: bool = False,
        verify_methods: Iterable[str] = DEFAULT_VERIFY_METHODS,
    ) -> None:
        self.get_response = get_response
        self.require_valid = require_valid
        self.verify_methods = {m.upper() for m in verify_methods}

    def __call__(self, request: Any) -> Any:
        method = str(getattr(request, "method", "GET")).upper()
        if method not in self.verify_methods:
            request.pressprotocol_author = None
            return self.get_response(request)

        body = getattr(request, "body", b"") or b""
        raw_headers = getattr(request, "headers", {}) or {}
        headers = {str(k).lower(): str(v) for k, v in raw_headers.items()}
        verification, claim = verify_request_payload(body, headers)

        request.pressprotocol_verification = verification
        request.pressprotocol_author = claim

        if self.require_valid and not verification["isValid"]:
            try:
                from django.http import JsonResponse  # type: ignore

                return JsonResponse(
                    {"error": "PressProtocol signature verification failed", "status": verification["status"]},
                    status=401,
                )
            except ImportError:
                raise PermissionError(f"PressProtocol signature verification failed: {verification['status']}")

        response = self.get_response(request)
        if hasattr(response, "__setitem__"):
            response["X-PressProtocol-Status"] = verification["status"]
        return response


PressProtocolMiddleware = PressProtocolASGIMiddleware
