"""Unified live ETA aggregation service with short-TTL thread-safe cache."""

import threading
import time
from typing import Any, Dict, List, Optional, Tuple

from ..config import ETA_CACHE_TTL_SEC
from ..db import Database
from ..providers import ctb, gmb, kmb, lrt, mtr, mtr_bus


class EtaService:
    """Fetches and caches normalized live ETAs across all 6 Hong Kong transport operators."""

    def __init__(self, db: Database, ttl_sec: int = ETA_CACHE_TTL_SEC):
        self.db = db
        self.ttl_sec = ttl_sec
        self._cache: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
        self._lock = threading.Lock()

    def _get_cached(self, key: str) -> Optional[List[Dict[str, Any]]]:
        now = time.monotonic()
        with self._lock:
            entry = self._cache.get(key)
            if entry and (now - entry[0]) <= self.ttl_sec:
                return entry[1]
        return None

    def _set_cached(self, key: str, value: List[Dict[str, Any]]) -> None:
        now = time.monotonic()
        with self._lock:
            if len(self._cache) > 1000:
                # Prune expired entries
                self._cache = {k: v for k, v in self._cache.items() if (now - v[0]) <= self.ttl_sec}
            self._cache[key] = (now, value)

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()

    def get_stop_etas(self, operator: str, stop_id: str, bypass_cache: bool = False) -> List[Dict[str, Any]]:
        op = operator.upper()
        cache_key = f"stop:{op}:{stop_id}"
        if not bypass_cache:
            cached = self._get_cached(cache_key)
            if cached is not None:
                return cached

        etas: List[Dict[str, Any]] = []
        try:
            if op == "KMB":
                etas = kmb.get_stop_etas(stop_id, self.db)
            elif op == "CTB":
                etas = ctb.get_stop_etas(stop_id, self.db)
            elif op == "GMB":
                etas = gmb.get_stop_etas(stop_id, self.db)
            elif op == "MTR":
                etas = mtr.get_stop_etas(stop_id, self.db)
            elif op == "LRT":
                etas = lrt.get_stop_etas(stop_id)
            elif op == "MTR_BUS":
                etas = mtr_bus.get_stop_etas(stop_id, self.db)
        except Exception:
            etas = []

        etas = _sort_etas(etas)
        self._set_cached(cache_key, etas)
        return etas

    def get_route_stop_etas(
        self,
        operator: str,
        route_key: str,
        stop_id: str,
        bypass_cache: bool = False,
    ) -> List[Dict[str, Any]]:
        op = operator.upper()
        cache_key = f"rs:{op}:{route_key}:{stop_id}"
        if not bypass_cache:
            cached = self._get_cached(cache_key)
            if cached is not None:
                return cached

        route = self.db.get_route(op, route_key)
        etas: List[Dict[str, Any]] = []
        try:
            if op == "KMB":
                parts = route_key.split(":")
                rc = route["route_code"] if route else parts[0]
                direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
                st = route["service_type"] if route else (parts[2] if len(parts) > 2 else "1")
                etas = kmb.get_route_stop_etas(stop_id, rc, direction, st)
            elif op == "CTB":
                parts = route_key.split(":")
                rc = route["route_code"] if route else parts[0]
                direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
                etas = ctb.get_route_stop_etas(stop_id, rc, direction)
            elif op == "GMB":
                if route:
                    rid = route["extra"].get("route_id")
                    rseq = route["extra"].get("route_seq", 1)
                    stops = self.db.get_route_stops("GMB", route_key)
                    match = next((s for s in stops if s["stop_id"] == str(stop_id)), None)
                    if rid and match:
                        etas = gmb.get_route_stop_etas(
                            int(rid),
                            int(rseq),
                            int(match["seq"]),
                            str(stop_id),
                            route_code=route["route_code"],
                            dest_tc=route["dest_tc"],
                            dest_en=route["dest_en"],
                        )
            elif op == "MTR":
                parts = route_key.split(":")
                line = route["route_code"] if route else parts[0]
                direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "UT")
                etas = mtr.get_line_station_etas(line, stop_id, direction_filter=direction, db=self.db)
            elif op == "LRT":
                parts = route_key.split(":")
                rno = route["route_code"] if route else parts[0]
                dest_tc = route["dest_tc"] if route else None
                etas = lrt.get_stop_etas(stop_id, route_filter=rno, dest_filter_tc=dest_tc)
                if not etas and dest_tc:
                    # Fallback without strict destination filter (circular / short-working trains)
                    etas = lrt.get_stop_etas(stop_id, route_filter=rno, dest_filter_tc=None)
            elif op == "MTR_BUS":
                parts = route_key.split(":")
                rc = route["route_code"] if route else parts[0].split("-")[0]
                direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
                dest_tc = route["dest_tc"] if route else ""
                dest_en = route["dest_en"] if route else ""
                etas = mtr_bus.get_route_stop_etas(
                    rc,
                    stop_id,
                    direction=direction,
                    route_key=route_key,
                    dest_tc=dest_tc,
                    dest_en=dest_en,
                )
        except Exception:
            etas = []

        etas = _sort_etas(etas)
        self._set_cached(cache_key, etas)
        return etas


def _sort_etas(etas: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return sorted(
        etas,
        key=lambda e: (
            e["eta_min"] is None,
            e["eta_min"] if e["eta_min"] is not None else 99999,
            e.get("seq", 99),
        ),
    )
