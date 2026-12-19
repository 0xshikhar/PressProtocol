import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any, Dict, List

from pressprotocol import PressProtocol


class _RecordingServer:
    def __init__(self) -> None:
        self.requests: List[Dict[str, Any]] = []
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                parent.requests.append(
                    {
                        "method": "GET",
                        "path": self.path,
                        "auth": self.headers.get("Authorization"),
                        "x_api_key": self.headers.get("X-API-Key"),
                    }
                )
                if self.path == "/api/v1/resolve/bafkreihdwdcefgh4":
                    self._send_json(
                        200,
                        {
                            "cid": "bafkreihdwdcefgh4",
                            "title": "Resolved Title",
                            "content": "Resolved markdown body",
                        },
                    )
                elif self.path == "/api/v1/metrics":
                    self._send_json(200, {"uptimeSeconds": 42, "status": "healthy"})
                else:
                    self._send_json(404, {"error": "not found"})

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8") if length else "{}"
                body = json.loads(raw)
                parent.requests.append(
                    {
                        "method": "POST",
                        "path": self.path,
                        "auth": self.headers.get("Authorization"),
                        "x_api_key": self.headers.get("X-API-Key"),
                        "body": body,
                    }
                )
                if self.path == "/api/v1/publish/raw":
                    self._send_json(
                        200,
                        {
                            "success": True,
                            "cid": "bafkreibm6jg3ux5q",
                            "title": body["title"],
                        },
                    )
                elif self.path == "/api/v1/publish/signed":
                    self._send_json(200, {"success": True, "cid": "bafkreipubsigned"})
                elif self.path == "/api/v1/verify":
                    self._send_json(200, {"isValid": True, "signatureValid": True})
                else:
                    self._send_json(401, {"error": "unauthorized"})

            def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
                encoded = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        self.httpd = HTTPServer(("127.0.0.1", 0), Handler)
        host, port = self.httpd.server_address
        self.base_url = f"http://{host}:{port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)


class ClientTests(unittest.TestCase):
    def setUp(self) -> None:
        self.server = _RecordingServer()

    def tearDown(self) -> None:
        self.server.close()

    def test_endpoint_normalization_and_publish_raw(self) -> None:
        client = PressProtocol(endpoint=self.server.base_url + "///", api_key="pp-key-123")
        self.assertEqual(client.endpoint, self.server.base_url)

        res = client.publish_raw(
            title="Test Article",
            content="Body content",
            tags=["news"],
            author="0xabc",
        )
        self.assertTrue(res["success"])
        self.assertEqual(res["cid"], "bafkreibm6jg3ux5q")

        recorded = self.server.requests[-1]
        self.assertEqual(recorded["path"], "/api/v1/publish/raw")
        self.assertEqual(recorded["auth"], "Bearer pp-key-123")
        self.assertEqual(recorded["x_api_key"], "pp-key-123")
        self.assertEqual(recorded["body"]["author"], "0xabc")

    def test_publish_signed_resolve_verify_metrics_and_http_error(self) -> None:
        client = PressProtocol(endpoint=self.server.base_url)

        signed_res = client.publish_signed(
            title="Zero Custody",
            content="Body",
            tags=["crypto"],
            timestamp="2026-12-01T12:00:00Z",
            public_key="aa" * 32,
            signature="bb" * 64,
        )
        self.assertTrue(signed_res["success"])
        self.assertIsNone(self.server.requests[-1]["auth"])

        resolved = client.resolve("bafkreihdwdcefgh4")
        self.assertEqual(resolved["title"], "Resolved Title")

        verified = client.verify(content="Body", public_key="aa" * 32, signature="bb" * 64)
        self.assertTrue(verified["isValid"])

        metrics = client.get_metrics()
        self.assertEqual(metrics["status"], "healthy")

        with self.assertRaises(RuntimeError) as ctx:
            client.resolve("bafkreimissing")
        self.assertIn("404", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
