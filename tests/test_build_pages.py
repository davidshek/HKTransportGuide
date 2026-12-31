"""Tests for the static GitHub Pages bundle builder."""

import json
from pathlib import Path
import re
import shutil
import subprocess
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

            sw = (out_dir / "sw.js").read_text(encoding="utf-8")
            self.assertIn("hktg-shell-v10", sw)
            self.assertIn("./js/icons.js", sw)
            self.assertIn('url.pathname.includes("/static-data/")', sw)
            self.assertNotIn('fetch(event.request, { cache: "no-store" })', sw)

            se = (out_dir / "js" / "static_engine.js").read_text(encoding="utf-8")
            self.assertIn('cache: "no-store"', se)

            css = (out_dir / "styles.css").read_text(encoding="utf-8")
            self.assertIn("overflow-x: clip;", css)
            self.assertIn("font-size: 16px;", css)

    def test_no_hardcoded_local_absolute_paths(self):
        project_root = Path(__file__).resolve().parent.parent
        for folder in ("backend", "scripts", "frontend", "tests"):
            for p in (project_root / folder).rglob("*"):
                if p.is_file() and p.suffix in (".py", ".js", ".html", ".css", ".json"):
                    if p.name == "test_build_pages.py":
                        continue
                    text = p.read_text(encoding="utf-8", errors="ignore")
                    self.assertNotIn("/Users/", text, f"Hardcoded local path found in {p}")

    def test_frontend_js_syntax_and_no_duplicate_functions(self):
        project_root = Path(__file__).resolve().parent.parent
        js_files = sorted((project_root / "frontend").rglob("*.js"))
        self.assertTrue(js_files)

        jsc_path = Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc")
        node_bin = shutil.which("node")

        for p in js_files:
            src = p.read_text(encoding="utf-8")
            # Cross-platform top-level duplicate function guard (column 0 declarations)
            top_fns = re.findall(r"^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(", src, flags=re.MULTILINE)
            dups = sorted({fn for fn in top_fns if top_fns.count(fn) > 1})
            self.assertEqual(dups, [], f"Duplicate top-level function(s) in {p.name}: {dups}")

            is_sw = p.name == "sw.js"
            if jsc_path.exists():
                check_fn = "checkScriptSyntax" if is_sw else "checkModuleSyntax"
                code = f"try {{ {check_fn}({json.dumps(src)}); }} catch (e) {{ print(String(e)); quit(1); }}"
                proc = subprocess.run([str(jsc_path), "-e", code], capture_output=True, text=True)
                self.assertEqual(
                    proc.returncode,
                    0,
                    f"JavaScriptCore syntax error in {p.relative_to(project_root)}: {proc.stdout.strip()} {proc.stderr.strip()}",
                )
            elif node_bin:
                cmd = [node_bin, "--check"] if is_sw else [node_bin, "--input-type=module", "--check"]
                proc = subprocess.run(cmd, input=src, capture_output=True, text=True)
                self.assertEqual(
                    proc.returncode,
                    0,
                    f"Node syntax error in {p.relative_to(project_root)}: {proc.stderr.strip()}",
                )


if __name__ == "__main__":
    unittest.main()
