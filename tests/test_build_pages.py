"""Tests for the static GitHub Pages bundle builder."""

import json
from pathlib import Path
import tempfile
import unittest

from backend.db import Database
from scripts.build_pages import build_bundle


class TestBuildPages(unittest.TestCase):
    def test_build_bundle_exports_compact_catalog_and_relative_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "sample.db"
            out_dir = tmp_path / "dist"

            db = Database(db_path)
            db.upsert_stops([("KMB", "S1", "旺角站", "Mong Kok", 22.3193, 114.1694, "{}")])
            db.upsert_routes([("KMB", "271:O:1", "271", "O", "1", "大埔", "Tai Po", "佐敦", "Jordan", "{}")])
            db.replace_route_stops("KMB", "271:O:1", [(1, "S1")])
            db.replace_route_timetables([("KMB", "271", "O", "1123", 12.1, '{"weekday":{"first":"05:30","last":"23:55","periods":[]}}')])

            manifest = build_bundle(out_dir=out_dir, from_db=db_path, sync_all=False)
            self.assertEqual(manifest["operators"]["KMB"]["stops_count"], 1)
            self.assertEqual(manifest["operators"]["KMB"]["routes_count"], 1)
            self.assertEqual(manifest["timetables"]["count"], 1)

            self.assertTrue((out_dir / ".nojekyll").exists())
            self.assertTrue((out_dir / "static-data" / "manifest.json").exists())
            self.assertTrue((out_dir / "static-data" / "kmb.json").exists())
            self.assertTrue((out_dir / "static-data" / "timetables.json").exists())
            tt_data = json.loads((out_dir / "static-data" / "timetables.json").read_text(encoding="utf-8"))
            self.assertIn("KMB:271:O", tt_data)
            self.assertEqual(tt_data["KMB:271:O"]["f"], 12.1)

            kmb_data = json.loads((out_dir / "static-data" / "kmb.json").read_text(encoding="utf-8"))
            self.assertIn("S1", kmb_data["stops"])
            self.assertEqual(kmb_data["routes"][0][0], "271:O:1")
            self.assertEqual(kmb_data["routes"][0][9], ["S1"])

            html = (out_dir / "index.html").read_text(encoding="utf-8")
            self.assertIn("./styles.css", html)
            self.assertIn("./js/app.js", html)
            self.assertIn("./manifest.json", html)


if __name__ == "__main__":
    unittest.main()
