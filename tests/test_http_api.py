"""Integration tests for the HTTP REST API server."""

import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.request

from backend.server import create_server


class TestHttpApi(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.server = create_server(
            host="127.0.0.1",
            port=0,
            db_path=Path(self.tmp.name) / "api.db",
            auto_sync=False,
        )
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _req(self, path, method="GET", body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if body is not None else {}
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, headers=headers, method=method)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))

    def test_health_and_bookmarks_endpoints(self):
        st, body = self._req("/api/health")
        self.assertEqual(st, 200)
        self.assertEqual(body["status"], "ok")

        st, g = self._req("/api/bookmarks/groups", method="POST", body={"name": "返學"})
        self.assertEqual(st, 201)
        gid = g["id"]

        st, bm = self._req(
            "/api/bookmarks",
            method="POST",
            body={
                "group_id": gid,
                "kind": "transfer",
                "title": "271 → EAL",
                "payload": {"mode": "before_boarding", "legs": [], "transfers": []},
            },
        )
        self.assertEqual(st, 201)
        bid = bm["id"]

        st, exported = self._req("/api/bookmarks/export")
        self.assertEqual(st, 200)
        self.assertTrue(any(x["name"] == "返學" for x in exported["groups"]))

        st, res = self._req(f"/api/bookmarks/{bid}", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(res["ok"])

        st, res = self._req(f"/api/bookmarks/groups/{gid}", method="DELETE")
        self.assertEqual(st, 200)
        self.assertTrue(res["ok"])


if __name__ == "__main__":
    unittest.main()
