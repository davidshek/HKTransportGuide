"""Tests for the static GitHub Pages bundle builder."""

import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

from backend.config import APP_VERSION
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
            self.assertEqual(manifest["app_version"], APP_VERSION)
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
            self.assertIn("hktg-shell-v14", sw)
            self.assertIn("./js/icons.js", sw)
            self.assertIn("./js/version.js", sw)
            ver_js = (out_dir / "js" / "version.js").read_text(encoding="utf-8")
            self.assertIn(f'APP_VERSION = "{APP_VERSION}"', ver_js)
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

    def test_static_engine_runtime_kmb_and_joint_merge(self):
        """Execute static_engine.js in a real JS runtime (Apple jsc or Node) to catch runtime ReferenceErrors."""
        project_root = Path(__file__).resolve().parent.parent
        engine_url = (project_root / "frontend" / "js" / "static_engine.js").as_uri()
        jsc_path = Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc")
        node_bin = shutil.which("node")
        if not jsc_path.exists() and not node_bin:
            self.skipTest("Neither jsc nor node available")

        harness = f"""
const isoPlus = (m) => new Date(Date.now() + m * 60000).toISOString();
const mockManifest = {{
  generated_at: "2026-12-31T00:00:00Z",
  operators: {{
    KMB: {{ file: "kmb.json", stops_count: 3, routes_count: 2 }},
    CTB: {{ file: "ctb.json", stops_count: 2, routes_count: 1 }},
    MTR: {{ file: "mtr.json", stops_count: 3, routes_count: 1 }},
    GMB: {{ file: "gmb.json", stops_count: 0, routes_count: 1 }},
    LRT: {{ file: "", stops_count: 0, routes_count: 0 }},
    MTR_BUS: {{ file: "", stops_count: 0, routes_count: 0 }},
  }},
  timetables: {{ file: "timetables.json" }},
}};
const mockMtr = {{
  stops: {{
    PRE: ["太子站", "Prince Edward", 22.3245, 114.1683],
    MEF: ["美孚站", "Mei Foo", 22.3375, 114.1376],
    KWF: ["葵芳站", "Kwai Fong", 22.3569, 114.1279],
  }},
  routes: [
    ["TWL:UT", "TWL", "UT", "1", "中環", "Central", "荃灣", "Tsuen Wan", {{ color: "#E2231A" }}, ["PRE", "MEF", "KWF"]],
  ],
}};
const mockGmb = {{
  stops: {{}},
  routes: [
    ["CATALOG:NT:88G", "88G", "1", "NT", "新界專線小巴", "NT GMB", "點擊載入詳細方向", "Tap to load", {{ region: "NT", hydrated: false }}, []],
  ],
}};
const mockTimetables = {{
  "KMB:X42C:I": {{
    f: 12.1,
    s: {{
      saturday: {{ first: "10:30", last: "19:00", periods: [{{ start: "10:30", end: "19:00", min_hw: 30, max_hw: 30 }}], departures: [] }},
      weekday: {{ first: "10:00", last: "22:15", periods: [{{ start: "10:00", end: "22:15", min_hw: 30, max_hw: 30 }}], departures: [] }},
    }},
  }},
}};
const mockKmb = {{
  stops: {{
    S_TKO: ["將軍澳工業邨", "TKO IE", 22.2831, 114.2703],
    S_KT: ["觀塘游泳池", "KT Pool", 22.3106, 114.2294],
    S_CEN: ["中環", "Central", 22.2877, 114.1516],
  }},
  routes: [
    ["98:O:1", "98", "O", "1", "將軍澳工業邨", "TKO IE", "牛頭角站(循環線)", "NTK", {{}}, ["S_TKO", "S_KT", "S_TKO"]],
    ["619:O:1", "619", "O", "1", "順利", "Shun Lee", "中環", "Central", {{}}, ["S_KT", "S_CEN"]],
    ["X42C:I:1", "X42C", "I", "1", "油塘", "Yau Tong", "長亨", "Cheung Hang", {{}}, ["S_KT", "S_CEN"]],
  ],
}};
const mockCtb = {{
  stops: {{
    C_KT: ["觀塘游泳池", "KT Pool", 22.3107, 114.2295],
    C_CEN: ["中環", "Central", 22.2878, 114.1517],
  }},
  routes: [
    ["619:I:1", "619", "I", "1", "順利", "Shun Lee", "中環", "Central", {{}}, ["C_KT", "C_CEN"]],
  ],
}};
globalThis.localStorage = {{ getItem: () => null, setItem: () => {{}} }};
globalThis.fetch = async (url) => {{
  const u = String(url);
  let body = {{ data: [] }};
  if (u.includes("manifest.json")) body = mockManifest;
  else if (u.includes("kmb.json")) body = mockKmb;
  else if (u.includes("ctb.json")) body = mockCtb;
  else if (u.includes("mtr.json")) body = mockMtr;
  else if (u.includes("gmb.json")) body = mockGmb;
  else if (u.includes("timetables.json")) body = mockTimetables;
  else if (u.includes("/kmb/stop-eta/S_TKO")) {{
    body = {{ data: [{{ route: "98", dir: "O", service_type: 1, seq: 1, eta_seq: 1, eta: isoPlus(12), dest_tc: "牛頭角站(循環線)", dest_en: "NTK" }}] }};
  }} else if (u.includes("/kmb/eta/S_TKO/98/1")) {{
    body = {{ data: [
      {{ route: "98", dir: "O", service_type: 1, seq: 1, eta_seq: 1, eta: isoPlus(15), dest_tc: "牛頭角站(循環線)", dest_en: "NTK" }},
      {{ route: "98", dir: "O", service_type: 1, seq: 23, eta_seq: 4, eta: isoPlus(3), dest_tc: "牛頭角站(循環線)", dest_en: "NTK" }},
    ] }};
  }} else if (u.includes("/kmb/eta/S_KT/619/1")) {{
    body = {{ data: [{{ route: "619", dir: "O", service_type: 1, seq: 1, eta_seq: 1, eta: isoPlus(45), dest_tc: "中環", dest_en: "Central" }}] }};
  }} else if (u.includes("/kmb/eta/S_KT/X42C/1")) {{
    body = {{ data: [] }};
  }} else if (u.includes("/citybus/eta/CTB/C_KT/619")) {{
    body = {{ data: [{{ route: "619", dir: "I", eta_seq: 1, eta: isoPlus(8), dest_tc: "中環", dest_en: "Central" }}] }};
  }} else if (u.includes("getSchedule.php")) {{
    body = {{ status: 1, data: {{ "TWL-PRE": {{ UP: [{{ seq: "1", dest: "TSW", plat: "1", time: new Date(Date.now() + 3 * 60000).toISOString().slice(0, 19).replace("T", " "), ttnt: "3" }}] }} }} }};
  }} else if (u.endsWith("/route/2008629")) {{
    body = {{ data: [{{ route_id: 2008629, region: "NT", route_code: "88G", description_tc: "額外班次", description_en: "Supplementary", directions: [{{ route_seq: 1, orig_tc: "葵芳站", orig_en: "Kwai Fong Station", dest_tc: "藍澄灣", dest_en: "Rambler Crest" }}] }}] }};
  }} else if (u.endsWith("/route-stop/2008629/1")) {{
    body = {{ data: {{ route_stops: [
      {{ stop_seq: 1, stop_id: 20016826, name_tc: "葵芳站", name_en: "Kwai Fong Station" }},
      {{ stop_seq: 2, stop_id: 20016827, name_tc: "藍澄灣", name_en: "Rambler Crest" }},
    ] }} }};
  }} else if (u.endsWith("/stop/20016826")) {{
    body = {{ data: {{ coordinates: {{ wgs84: {{ latitude: 22.3570, longitude: 114.1280 }} }} }} }};
  }} else if (u.endsWith("/stop/20016827")) {{
    body = {{ data: {{ coordinates: {{ wgs84: {{ latitude: 22.3420, longitude: 114.1080 }} }} }} }};
  }} else if (u.endsWith("/eta/route-stop/2008629/1/1")) {{
    body = {{ data: {{ stop_id: 20016826, enabled: true, eta: [{{ eta_seq: 1, diff: 16, timestamp: new Date(Date.now() + 16 * 60000).toISOString(), remarks_tc: "未開出", remarks_en: "Scheduled" }}] }} }};
  }}
  return {{ ok: true, status: 200, json: async () => body }};
}};
(async () => {{
  const mod = await import({json.dumps(engine_url)});
  const {{ staticApi }} = mod;
  const nb = await staticApi.nearby(22.2831, 114.2703, 500, ["KMB"], true);
  if (!nb.stops.length || !nb.stops[0].routes[0].etas.length) throw new Error("KMB nearby returned empty ETAs");
  const ev98 = await staticApi.transferEvaluate(
    [{{ operator: "KMB", route_key: "98:O:1", board_stop_id: "S_TKO", board_stop_seq: 1, alight_stop_id: "S_TKO", alight_stop_seq: 23, ride_min: 30 }}],
    [],
    "before_boarding",
    true
  );
  if (!ev98.journeys.length || ev98.journeys[0].legs[0].board_in_min < 10) {{
    throw new Error("KMB 98 circular seq=1 filter failed: " + JSON.stringify(ev98.journeys));
  }}
  const b619 = await staticApi.batchEta([{{ operator: "KMB", route_key: "619:O:1", stop_id: "S_KT" }}], true);
  const etas619 = b619.results[0].etas;
  if (etas619.length < 2 || etas619[0].eta_operator !== "CTB" || etas619[1].eta_operator !== "KMB") {{
    throw new Error("Joint 619 KMB+CTB merge failed: " + JSON.stringify(etas619));
  }}
  // Test GMB numeric route_id:route_seq auto-heal (2008629:1 missing from gmb.json)
  const candGmb = await staticApi.transferCandidates([
    {{ operator: "MTR", route_key: "TWL:UT", board_stop_id: "PRE" }},
    {{ operator: "GMB", route_key: "2008629:1" }},
  ]);
  if (!candGmb.segments[0].candidates.length) {{
    throw new Error("GMB 2008629:1 auto-heal transferCandidates failed: " + JSON.stringify(candGmb));
  }}
  // Test MTR calibrated station-distance ride_min auto-recalc & GMB live ETA after auto-heal
  const evMtrGmb = await staticApi.transferEvaluate(
    [
      {{ operator: "MTR", route_key: "TWL:UT", board_stop_id: "PRE", alight_stop_id: "KWF", ride_min: 1, manual_ride: false }},
      {{ operator: "GMB", route_key: "2008629:1", board_stop_id: "20016826", alight_stop_id: "20016827", ride_min: 8 }},
    ],
    [{{ walk_min: 2, walk_distance_m: 15 }}],
    "before_boarding",
    true
  );
  if (!evMtrGmb.journeys.length || evMtrGmb.journeys[0].legs[0].ride_min < 6 || !evMtrGmb.journeys[0].all_connected) {{
    throw new Error("MTR distance recalc or GMB 2008629:1 ETA failed: " + JSON.stringify(evMtrGmb.journeys));
  }}
  // Test before_first_bus on Saturday 08:45 HKT (first bus 10:30)
  const realDateNow = Date.now;
  Date.now = () => Date.parse("2027-01-02T00:45:00Z");
  try {{
    const evEarly = await staticApi.transferEvaluate(
      [
        {{ operator: "KMB", route_key: "98:O:1", board_stop_id: "S_TKO", board_stop_seq: 1, alight_stop_id: "S_KT", ride_min: 15 }},
        {{ operator: "KMB", route_key: "X42C:I:1", board_stop_id: "S_KT", alight_stop_id: "S_CEN", ride_min: 30 }},
      ],
      [{{ walk_min: 2, walk_distance_m: 50 }}],
      "before_boarding",
      true
    );
    const trEarly = evEarly.journeys[0]?.transfers?.[0];
    if (!trEarly || trEarly.status !== "before_first_bus" || trEarly.first_bus !== "10:30") {{
      throw new Error("Expected before_first_bus (10:30), got: " + JSON.stringify(trEarly));
    }}
  }} finally {{
    Date.now = realDateNow;
  }}
  const nbStops = await staticApi.nearbyStops(22.3106, 114.2294, 300, 10);
  if (!nbStops.stops || nbStops.stops.length < 2) {{
    throw new Error("nearbyStops failed to return surrounding multi-op stops: " + JSON.stringify(nbStops));
  }}
  if (typeof print === "function") print("STATIC_ENGINE_RUNTIME_OK");
  else console.log("STATIC_ENGINE_RUNTIME_OK");
}})().catch((err) => {{
  if (typeof print === "function") print("RUNTIME_FAIL: " + err + "\\n" + (err && err.stack || ""));
  else console.error("RUNTIME_FAIL:", err);
  if (typeof quit === "function") quit(1);
  else process.exit(1);
}});
"""
        if jsc_path.exists():
            proc = subprocess.run([str(jsc_path), "-e", harness], capture_output=True, text=True)
        else:
            proc = subprocess.run([node_bin, "--input-type=module", "-e", harness], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, f"static_engine runtime test failed:\n{proc.stdout}\n{proc.stderr}")
        self.assertIn("STATIC_ENGINE_RUNTIME_OK", proc.stdout)


if __name__ == "__main__":
    unittest.main()
