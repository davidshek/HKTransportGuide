"""Build a self-contained static GitHub Pages bundle (dist/) for HKTransportGuide.

Supports two modes:
  - `--from-db <path>`: Export directly from an existing SQLite DB (fast local build).
  - `--sync-all`: Sync all 6 official Hong Kong transport operators concurrently into a fresh SQLite DB,
    then export compact per-operator static JSON catalogs into `dist/static-data/`.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import json
import logging
from pathlib import Path
import shutil
import sys
import tempfile
import time
from typing import Any, Dict, List

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from backend.config import APP_VERSION, FRONTEND_DIR, OPERATORS
from backend.db import Database
from backend.providers import ctb, gmb, gtfs_timetable, kmb, lrt, mtr, mtr_bus

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("build_pages")


def sync_all_operators(db: Database, max_workers: int = 12) -> None:
    """Sync all 6 Hong Kong official transport datasets for static Pages build."""
    logger.info("Syncing bulk operators: KMB, MTR, LRT, MTR_BUS, CTB routes, GMB catalog...")
    with ThreadPoolExecutor(max_workers=7) as pool:
        futs = {
            pool.submit(kmb.sync_static, db, True): "KMB",
            pool.submit(mtr.sync_static, db): "MTR",
            pool.submit(lrt.sync_static, db): "LRT",
            pool.submit(mtr_bus.sync_static, db): "MTR_BUS",
            pool.submit(ctb.sync_routes, db): "CTB_ROUTES",
            pool.submit(gmb.sync_route_catalog, db): "GMB_ROUTES",
            pool.submit(gtfs_timetable.sync_timetables, db): "GTFS_TIMETABLES",
        }
        for fut, name in futs.items():
            try:
                res = fut.result()
                logger.info("Finished %s: %s", name, res)
            except Exception as exc:
                logger.warning("Failed %s: %s", name, exc)

    # Full CTB route-stops & stop metadata in parallel
    ctb_routes = db.get_routes_for_operator("CTB")
    logger.info("Syncing CTB route-stops for %d route directions...", len(ctb_routes))
    all_ctb_sids = set()

    def _ctb_rs(r: Dict[str, Any]):
        try:
            stops = ctb.sync_route_stops(db, r["route_code"], r["direction"], fetch_stop_meta=False)
            return [s["stop_id"] for s in stops]
        except Exception:
            return []

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        for sids in pool.map(_ctb_rs, ctb_routes):
            all_ctb_sids.update(sids)

    logger.info("Fetching CTB stop coordinates for %d unique stops...", len(all_ctb_sids))
    ctb.ensure_stops_metadata(db, sorted(all_ctb_sids), max_workers=max_workers)

    # Full GMB route hydration & stop coords with bounded retry so CI stays inside ~10-12 min
    gmb_workers = max(1, min(max_workers, 10))

    def _gmb_one(row, deadline=None):
        if deadline is not None and time.monotonic() > deadline:
            return False
        try:
            gmb.hydrate_route_code(db, row["service_type"], row["route_code"], fetch_coords=False)
            return True
        except Exception:
            return False

    for attempt in range(1, 3):
        conn = db.connect()
        try:
            gmb_placeholders = conn.execute(
                "SELECT route_code, service_type FROM routes WHERE operator = 'GMB' AND route_key LIKE 'CATALOG:%'"
            ).fetchall()
        finally:
            conn.close()
        if not gmb_placeholders:
            break
        # Cap retry pass to 180s so permanently broken upstream GMB endpoints never bloat CI time
        pass_deadline = (time.monotonic() + 180.0) if attempt > 1 else None
        logger.info("Hydrating %d GMB routes (pass %d/2, workers=%d)...", len(gmb_placeholders), attempt, gmb_workers)
        with ThreadPoolExecutor(max_workers=gmb_workers) as pool:
            list(pool.map(lambda r: _gmb_one(r, pass_deadline), gmb_placeholders))
        if attempt < 2:
            time.sleep(1.5)

    missing_gmb = db.get_missing_coord_stop_ids("GMB", limit=20000)
    if missing_gmb:
        logger.info("Fetching GMB wgs84 coordinates for %d unique stops...", len(missing_gmb))
        gmb.ensure_stops_coords(db, missing_gmb, max_workers=gmb_workers)

    # Retry KMB route-stop after CTB/GMB cooldown if KMB CloudFront rate-limited the initial burst
    if db.count_operator_records("KMB")["route_stops"] == 0:
        logger.info("Retrying KMB bulk route-stop after cooldown...")
        try:
            res = kmb.sync_static(db, force=False)
            logger.info("KMB retry succeeded: %s", res)
        except Exception as exc:
            logger.warning("KMB retry failed: %s", exc)


def export_static_data(db: Database, out_dir: Path) -> Dict[str, Any]:
    """Export compact per-operator JSON files to out_dir/static-data/."""
    static_dir = out_dir / "static-data"
    static_dir.mkdir(parents=True, exist_ok=True)

    manifest: Dict[str, Any] = {
        "version": 1,
        "app_version": APP_VERSION,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "operators": {},
    }

    conn = db.connect()
    try:
        for op in OPERATORS:
            stops_rows = conn.execute(
                "SELECT stop_id, name_tc, name_en, lat, lng FROM stops WHERE operator = ? ORDER BY stop_id",
                (op,),
            ).fetchall()
            stops_map: Dict[str, List[Any]] = {}
            for s in stops_rows:
                lat = round(float(s["lat"]), 5) if s["lat"] is not None else None
                lng = round(float(s["lng"]), 5) if s["lng"] is not None else None
                stops_map[s["stop_id"]] = [s["name_tc"], s["name_en"], lat, lng]

            rs_rows = conn.execute(
                "SELECT route_key, seq, stop_id FROM route_stops WHERE operator = ? ORDER BY route_key, seq ASC",
                (op,),
            ).fetchall()
            rs_by_route: Dict[str, List[str]] = {}
            for rs in rs_rows:
                rs_by_route.setdefault(rs["route_key"], []).append(rs["stop_id"])

            routes_rows = conn.execute(
                """
                SELECT route_key, route_code, direction, service_type, orig_tc, orig_en, dest_tc, dest_en, extra_json
                FROM routes
                WHERE operator = ?
                ORDER BY route_code, direction
                """,
                (op,),
            ).fetchall()

            compact_routes: List[List[Any]] = []
            for r in routes_rows:
                rk = r["route_key"]
                seq_stops = rs_by_route.get(rk, [])
                # Keep catalog GMB placeholders too so on-demand hydration works even if partial sync
                extra = json.loads(r["extra_json"] or "{}")
                slim_extra: Dict[str, Any] = {}
                for k in ("color", "region", "route_id", "route_seq", "hydrated", "line_name_tc", "line_name_en"):
                    if k in extra:
                        slim_extra[k] = extra[k]
                compact_routes.append(
                    [
                        rk,
                        r["route_code"],
                        r["direction"],
                        r["service_type"],
                        r["orig_tc"],
                        r["orig_en"],
                        r["dest_tc"],
                        r["dest_en"],
                        slim_extra,
                        seq_stops,
                    ]
                )

            payload = {
                "operator": op,
                "stops": stops_map,
                "routes": compact_routes,
            }
            fname = f"{op.lower()}.json"
            (static_dir / fname).write_text(
                json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )
            manifest["operators"][op] = {
                "file": fname,
                "stops_count": len(stops_map),
                "routes_count": len(compact_routes),
                "route_stops_count": len(rs_rows),
            }
            logger.info(
                "Exported %s -> %s (%d stops, %d routes, %d route_stops)",
                op,
                fname,
                len(stops_map),
                len(compact_routes),
                len(rs_rows),
            )
        # Export compact official TD GTFS timetables & full fares
        tt_rows = conn.execute(
            "SELECT operator, route_code, direction, gtfs_route_id, full_fare, schedule_json FROM route_timetables ORDER BY operator, route_code, direction"
        ).fetchall()
        tt_map: Dict[str, Any] = {}
        for tr in tt_rows:
            op = tr["operator"]
            # Key format: "GMB:<gtfs_route_id>:<dir>" for GMB, and "<OP>:<route_code>:<dir>" for buses
            key = f"{op}:{tr['gtfs_route_id']}:{tr['direction']}" if op == "GMB" else f"{op}:{tr['route_code'].upper()}:{tr['direction']}"
            tt_map[key] = {
                "f": tr["full_fare"],
                "s": json.loads(tr["schedule_json"] or "{}"),
            }
        (static_dir / "timetables.json").write_text(
            json.dumps(tt_map, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        manifest["timetables"] = {"file": "timetables.json", "count": len(tt_map)}
        logger.info("Exported timetables -> timetables.json (%d entries)", len(tt_map))
    finally:
        conn.close()

    (static_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return manifest


def build_bundle(out_dir: Path, from_db: Path = None, sync_all: bool = False, max_workers: int = 12) -> Dict[str, Any]:
    if out_dir.exists():
        shutil.rmtree(out_dir)
    shutil.copytree(FRONTEND_DIR, out_dir)
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")

    if sync_all:
        with tempfile.TemporaryDirectory() as tmp:
            db = Database(Path(tmp) / "pages_sync.db")
            sync_all_operators(db, max_workers=max_workers)
            return export_static_data(db, out_dir)
    else:
        db_path = from_db or (ROOT_DIR / "data" / "hk_transport.db")
        db = Database(db_path)
        return export_static_data(db, out_dir)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build static GitHub Pages bundle for HKTransportGuide")
    parser.add_argument("--out", default="dist", help="Output directory (default: dist)")
    parser.add_argument("--from-db", default=None, help="Existing SQLite DB path to export from")
    parser.add_argument("--sync-all", action="store_true", help="Sync fresh data from all 6 official APIs")
    parser.add_argument("--workers", type=int, default=12, help="Concurrent workers for CTB/GMB sync")
    args = parser.parse_args()

    out_dir = Path(args.out).resolve()
    from_db = Path(args.from_db).resolve() if args.from_db else None
    manifest = build_bundle(out_dir, from_db=from_db, sync_all=args.sync_all, max_workers=args.workers)
    logger.info("Static bundle ready at %s", out_dir)
    logger.info("Manifest summary: %s", json.dumps(manifest["operators"], ensure_ascii=False))


if __name__ == "__main__":
    main()
