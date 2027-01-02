"""Two-tier static data synchronization manager with on-demand cache-through."""

from concurrent.futures import ThreadPoolExecutor
import logging
import threading
import time
from typing import Any, Dict, List, Optional

from ..db import Database
from ..providers import ctb, gmb, gtfs_timetable, kmb, lrt, mtr, mtr_bus

logger = logging.getLogger("hktg.sync")


class SyncManager:
    """Manages initial fast bootstrap, background indexing for CTB/GMB, and on-demand hydration."""

    def __init__(self, db: Database):
        self.db = db
        self._lock = threading.Lock()
        self._bg_started = False
        self._stop_event = threading.Event()
        self._route_locks: Dict[str, threading.Lock] = {}

    def _get_route_lock(self, key: str) -> threading.Lock:
        with self._lock:
            if key not in self._route_locks:
                self._route_locks[key] = threading.Lock()
            return self._route_locks[key]

    def start_background_sync(self, force: bool = False) -> None:
        with self._lock:
            if self._bg_started and not force:
                return
            self._bg_started = True
        t = threading.Thread(target=self._run_full_sync, args=(force,), daemon=True, name="hktg-sync")
        t.start()

    def stop(self) -> None:
        self._stop_event.set()

    def _run_full_sync(self, force: bool = False) -> None:
        """Tier 1: bulk operators in parallel; Tier 2: progressive CTB & GMB indexing."""
        try:
            tier1_tasks = []
            if force or self.db.count_operator_records("KMB")["route_stops"] < 1000:
                tier1_tasks.append(("KMB", kmb.sync_static))
            if force or self.db.count_operator_records("MTR")["route_stops"] == 0:
                tier1_tasks.append(("MTR", mtr.sync_static))
            if force or self.db.count_operator_records("LRT")["route_stops"] == 0:
                tier1_tasks.append(("LRT", lrt.sync_static))
            if force or self.db.count_operator_records("MTR_BUS")["route_stops"] == 0:
                tier1_tasks.append(("MTR_BUS", mtr_bus.sync_static))
            if force or self.db.count_operator_records("CTB")["routes"] == 0:
                tier1_tasks.append(("CTB", ctb.sync_routes))
            if force or self.db.count_operator_records("GMB")["routes"] == 0:
                tier1_tasks.append(("GMB", gmb.sync_route_catalog))
            if force or self.db.count_timetables() == 0:
                tier1_tasks.append(("TIMETABLES", gtfs_timetable.sync_timetables))

            if tier1_tasks:
                with ThreadPoolExecutor(max_workers=len(tier1_tasks)) as pool:
                    futs = {pool.submit(fn, self.db): op for op, fn in tier1_tasks}
                    for fut, op in futs.items():
                        try:
                            fut.result()
                            logger.info("Tier-1 sync finished for %s", op)
                        except Exception as exc:
                            logger.warning("Tier-1 sync failed for %s: %s", op, exc)

            # Tier 2: Progressive background indexing for CTB & GMB stops so Nearby & Transfer cover all 6 modes
            self._index_ctb_background()
            self._index_gmb_background()
        finally:
            with self._lock:
                self._bg_started = False

    def _index_ctb_background(self) -> None:
        total = self.db.count_operator_records("CTB")["routes"]
        if total == 0:
            return
        while not self._stop_event.is_set():
            unindexed = self.db.get_unindexed_routes("CTB", limit=20)
            if not unindexed:
                self.db.update_sync_meta("CTB", "ready", total, total)
                return
            done_now = total - len(self.db.get_unindexed_routes("CTB", limit=total))
            self.db.update_sync_meta("CTB", "indexing", done_now, total)
            for r in unindexed:
                if self._stop_event.is_set():
                    return
                try:
                    stops = ctb.sync_route_stops(self.db, r["route_code"], r["direction"], fetch_stop_meta=True)
                    if not stops:
                        # Mark empty direction with sentinel? Leave empty but skip infinite loop by tracking?
                        # Actually remove empty direction route if CTB API returns 0 stops (circular / 1-way route)
                        self._delete_empty_ctb_route(r["route_key"])
                except Exception as exc:
                    logger.debug("CTB route %s error: %s", r["route_key"], exc)
                time.sleep(0.05)

    def _delete_empty_ctb_route(self, route_key: str) -> None:
        with self.db._write_lock:
            conn = self.db.connect()
            try:
                conn.execute("DELETE FROM routes WHERE operator = 'CTB' AND route_key = ?", (route_key,))
                conn.commit()
            finally:
                conn.close()

    def _index_gmb_background(self) -> None:
        while not self._stop_event.is_set():
            conn = self.db.connect()
            try:
                rows = conn.execute(
                    "SELECT route_key, route_code, service_type FROM routes WHERE operator = 'GMB' AND route_key LIKE 'CATALOG:%' LIMIT 15"
                ).fetchall()
                remaining = conn.execute(
                    "SELECT COUNT(*) FROM routes WHERE operator = 'GMB' AND route_key LIKE 'CATALOG:%'"
                ).fetchone()[0]
                total_gmb = conn.execute("SELECT COUNT(*) FROM routes WHERE operator = 'GMB'").fetchone()[0]
            finally:
                conn.close()

            if not rows:
                self.db.update_sync_meta("GMB", "ready", total_gmb, total_gmb)
                return

            synced = max(0, total_gmb - remaining)
            self.db.update_sync_meta("GMB", "indexing", synced, total_gmb)
            for row in rows:
                if self._stop_event.is_set():
                    return
                region = row["service_type"]
                code = row["route_code"]
                try:
                    hydrated = gmb.hydrate_route_code(self.db, region, code, fetch_coords=True)
                    if not hydrated:
                        gmb._delete_placeholder(self.db, row["route_key"])
                except Exception as exc:
                    logger.debug("GMB %s %s error: %s", region, code, exc)
                time.sleep(0.06)

    def ensure_route_stops(self, operator: str, route_key: str) -> Dict[str, Any]:
        """On-demand cache-through: guarantee a route's stops and coordinates exist in SQLite."""
        op = operator.upper()
        lock = self._get_route_lock(f"{op}:{route_key}")
        with lock:
            route = self.db.get_route(op, route_key)
            stops = self.db.get_route_stops(op, route_key)

            if op == "KMB":
                if not stops and route:
                    stops = kmb.sync_single_route_stops(
                        self.db, route["route_code"], route["direction"], route["service_type"]
                    )
            elif op == "CTB":
                if not stops and route:
                    stops = ctb.sync_route_stops(self.db, route["route_code"], route["direction"], fetch_stop_meta=True)
                elif stops and any(s["lat"] is None for s in stops):
                    ctb.ensure_stops_metadata(self.db, [s["stop_id"] for s in stops])
                    stops = self.db.get_route_stops(op, route_key)

            elif op == "GMB":
                if route_key.startswith("CATALOG:") and route:
                    region = route["extra"].get("region") or route["service_type"]
                    hydrated = gmb.hydrate_route_code(self.db, region, route["route_code"], fetch_coords=True)
                    if hydrated:
                        route = hydrated[0]
                        route_key = route["route_key"]
                        stops = self.db.get_route_stops("GMB", route_key)
                elif not route and ":" in route_key:
                    parts = route_key.split(":", 1)
                    if parts[0].isdigit() and parts[1].isdigit():
                        gmb.hydrate_route_by_id(self.db, int(parts[0]), fetch_coords=True)
                        route = self.db.get_route("GMB", route_key)
                        stops = self.db.get_route_stops("GMB", route_key)
                elif route and not stops:
                    rid = route["extra"].get("route_id")
                    rseq = route["extra"].get("route_seq", 1)
                    if rid:
                        gmb.sync_route_stops(self.db, int(rid), int(rseq), fetch_coords=True)
                        stops = self.db.get_route_stops("GMB", route_key)
                elif stops and any(s["lat"] is None for s in stops):
                    gmb.ensure_stops_coords(self.db, [s["stop_id"] for s in stops])
                    stops = self.db.get_route_stops("GMB", route_key)

            return {"route": route, "route_key": route_key, "stops": stops}
