import asyncio
import io
import json
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Tuple

from pressprotocol.middleware import (
    PressProtocolDjangoMiddleware,
    PressProtocolMiddleware,
    PressProtocolWSGIMiddleware,
)
from pressprotocol.protocol import public_key_from_private, sign_article_v2

TEST_SEED_HEX = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
TEST_PUB_HEX = public_key_from_private(TEST_SEED_HEX)


def _signed_payload(content: str = "Authenticated body") -> bytes:
    title = "Middleware Test"
    tags = ["fastapi", "django"]
    ts = "2026-12-01T12:00:00Z"
    sig = sign_article_v2(title, tags, ts, content, TEST_SEED_HEX)
    return json.dumps(
        {
            "title": title,
            "tags": tags,
            "timestamp": ts,
            "content": content,
            "publisher": {"publicKey": TEST_PUB_HEX, "signature": sig},
        }
    ).encode("utf-8")


class MiddlewareTests(unittest.TestCase):
    def test_asgi_middleware_injects_verified_author_and_rejects_tampering(self) -> None:
        captured: Dict[str, Any] = {}

        async def downstream(scope: Dict[str, Any], receive: Any, send: Any) -> None:
            msg = await receive()
            captured["author"] = scope["state"]["author"]
            captured["body"] = msg["body"]
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok", "more_body": False})

        app = PressProtocolMiddleware(downstream, require_valid=True)

        async def run_request(body: bytes) -> Tuple[int, Dict[bytes, bytes], bytes]:
            sent: List[Dict[str, Any]] = []
            once = False

            async def receive() -> Dict[str, Any]:
                nonlocal once
                if not once:
                    once = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return {"type": "http.disconnect"}

            async def send(msg: Dict[str, Any]) -> None:
                sent.append(msg)

            scope = {"type": "http", "method": "POST", "path": "/articles", "headers": []}
            await app(scope, receive, send)
            start = sent[0]
            headers = dict(start.get("headers", []))
            resp_body = b"".join(m.get("body", b"") for m in sent[1:])
            return start["status"], headers, resp_body

        valid_body = _signed_payload()
        status, headers, _ = asyncio.run(run_request(valid_body))
        self.assertEqual(status, 200)
        self.assertEqual(headers[b"x-pressprotocol-status"], b"verified")
        self.assertIsNotNone(captured["author"])
        self.assertEqual(captured["author"].public_key, TEST_PUB_HEX)
        self.assertEqual(captured["author"]["verified"], True)
        self.assertEqual(captured["body"], valid_body)

        tampered = json.loads(valid_body.decode("utf-8"))
        tampered["content"] = "Tampered content"
        bad_status, _, bad_resp = asyncio.run(run_request(json.dumps(tampered).encode("utf-8")))
        self.assertEqual(bad_status, 401)
        self.assertEqual(json.loads(bad_resp.decode("utf-8"))["status"], "invalid")

    def test_wsgi_middleware_verifies_and_replays_input(self) -> None:
        observed: Dict[str, Any] = {}

        def wsgi_app(environ: Dict[str, Any], start_response: Any) -> List[bytes]:
            observed["author"] = environ["pressprotocol.author"]
            observed["body"] = environ["wsgi.input"].read()
            start_response("200 OK", [("Content-Type", "text/plain")])
            return [b"ok"]

        wrapped = PressProtocolWSGIMiddleware(wsgi_app, require_valid=True)
        body = _signed_payload()
        environ: Dict[str, Any] = {
            "REQUEST_METHOD": "POST",
            "CONTENT_LENGTH": str(len(body)),
            "wsgi.input": io.BytesIO(body),
        }
        status_out: List[Tuple[str, Any]] = []
        resp = b"".join(wrapped(environ, lambda s, h, e=None: status_out.append((s, h))))
        self.assertEqual(resp, b"ok")
        self.assertTrue(status_out[0][0].startswith("200"))
        self.assertEqual(observed["author"].public_key, TEST_PUB_HEX)
        self.assertEqual(observed["body"], body)

        bad_body = json.dumps({"title": "t", "content": "c", "timestamp": "2026-12-01T12:00:00Z"}).encode("utf-8")
        bad_env: Dict[str, Any] = {
            "REQUEST_METHOD": "POST",
            "CONTENT_LENGTH": str(len(bad_body)),
            "wsgi.input": io.BytesIO(bad_body),
        }
        bad_status: List[Tuple[str, Any]] = []
        wrapped(bad_env, lambda s, h, e=None: bad_status.append((s, h)))
        self.assertTrue(bad_status[0][0].startswith("401"))

    def test_django_middleware_attaches_author_in_passive_mode(self) -> None:
        def handler(req: Any) -> Dict[str, str]:
            return {"author": req.pressprotocol_author.public_key if req.pressprotocol_author else ""}

        mw = PressProtocolDjangoMiddleware(handler, require_valid=False)
        req = SimpleNamespace(method="POST", body=_signed_payload(), headers={})
        resp = mw(req)
        self.assertEqual(resp["author"], TEST_PUB_HEX)
        self.assertEqual(resp["X-PressProtocol-Status"], "verified")

        unsigned_req = SimpleNamespace(method="POST", body=b"{}", headers={})
        unsigned_resp = mw(unsigned_req)
        self.assertEqual(unsigned_resp["author"], "")
        self.assertEqual(unsigned_resp["X-PressProtocol-Status"], "unsigned")


if __name__ == "__main__":
    unittest.main()
