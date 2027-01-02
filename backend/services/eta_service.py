"""Unified live ETA aggregation service with short-TTL thread-safe cache."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

from ..config import ETA_CACHE_TTL_SEC
from ..db import Database
from ..geo import haversine_m
from ..providers import ctb, gmb, kmb, lrt, mtr, mtr_bus


def _dest_tokens_overlap(a_tc: str, b_tc: str) -> bool:
    a = (a_tc or "").replace("(", "").replace(")", "").replace("（", "").replace("）", "").replace(" ", "")
    b = (b_tc or "").replace("(", "").replace(")", "").replace("（", "").replace("）", "").replace(" ", "")
    if not a or not b:
        return False
    if a in b or b in a:
        return True
    # Check 2-char CJK shingle overlap
    shingles_a = {a[i : i + 2] for i in range(max(0, len(a) - 1))}
    shingles_b = {b[i : i + 2] for i in range(max(0, len(b) - 1))}
    return bool(shingles_a & shingles_b)


def _merge_joint_etas(
    primary_op: str,
    primary_rk: str,
    primary_dir: str,
    primary_stop_id: str,
    primary_etas: List[Dict[str, Any]],
    partner_op: str,
    partner_etas: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    merged: List[Dict[str, Any]] = []
    for e in primary_etas:
        item = dict(e)
        item["eta_operator"] = item.get("eta_operator") or primary_op
        item["joint_operated"] = True
        merged.append(item)
    for e in partner_etas:
        if e.get("eta_min") is None and not e.get("eta_iso"):
            continue
        item = dict(e)
        item["operator"] = primary_op
        item["route_key"] = primary_rk
        item["direction"] = primary_dir
        item["stop_id"] = primary_stop_id
        item["eta_operator"] = partner_op
        item["joint_operated"] = True
        merged.append(item)

    merged = _sort_etas(merged)
    deduped: List[Dict[str, Any]] = []
    for e in merged:
        iso = e.get("eta_iso")
        e_op = e.get("eta_operator")
        is_dup = False
        if iso:
            try:
                t1 = datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
                for prev in deduped:
                    if prev.get("eta_operator") == e_op and prev.get("eta_iso"):
                        t0 = datetime.fromisoformat(prev["eta_iso"].replace("Z", "+00:00")).timestamp()
                        if abs(t1 - t0) <= 30.0:
                            is_dup = True
                            break
            except Exception:
                pass
        if not is_dup:
            deduped.append(e)
    return deduped


class EtaService:
    """Fetches and caches normalized live ETAs across all 6 Hong Kong transport operators."""

    def __init__(self, db: Database, ttl_sec: int = ETA_CACHE_TTL_SEC):
        self.db = db
        self.ttl_sec = ttl_sec
        self._cache: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
        self._joint_cache: Dict[str, Optional[Tuple[str, str, str]]] = {}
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
                self._cache = {k: v for k, v in self._cache.items() if (now - v[0]) <= self.ttl_sec}
            self._cache[key] = (now, value)

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()
            self._joint_cache.clear()

    def find_joint_partner(
        self,
        operator: str,
        route_key: str,
        stop_id: str,
    ) -> Optional[Tuple[str, str, str]]:
        """Return (partner_op, partner_route_key, partner_stop_id) for true KMB<->CTB joint routes."""
        op = operator.upper()
        if op not in ("KMB", "CTB"):
            return None
        jkey = f"{op}:{route_key}:{stop_id}"
        with self._lock:
            if jkey in self._joint_cache:
                return self._joint_cache[jkey]

        partner_op = "CTB" if op == "KMB" else "KMB"
        route = self.db.get_route(op, route_key)
        stop = self.db.get_stop(op, stop_id)
        if not route or not stop or stop.get("lat") is None or stop.get("lng") is None:
            with self._lock:
                self._joint_cache[jkey] = None
            return None

        partner_routes = self.db.get_routes_by_code(partner_op, route["route_code"])
        if not partner_routes:
            with self._lock:
                self._joint_cache[jkey] = None
            return None

        own_stops = [s for s in self.db.get_route_stops(op, route_key) if s.get("lat") is not None and s.get("lng") is not None]
        own_orig = own_stops[0] if own_stops else None
        own_term = own_stops[-1] if own_stops else None

        best_match: Optional[Tuple[float, str, str, str]] = None
        for pr in partner_routes:
            p_stops = [s for s in self.db.get_route_stops(partner_op, pr["route_key"]) if s.get("lat") is not None and s.get("lng") is not None]
            if not p_stops:
                continue
            nearest_p = None
            nearest_d = 999999.0
            for ps in p_stops:
                if abs(ps["lat"] - stop["lat"]) > 0.003 or abs(ps["lng"] - stop["lng"]) > 0.003:
                    continue
                d = haversine_m(stop["lat"], stop["lng"], ps["lat"], ps["lng"])
                if d < nearest_d:
                    nearest_d = d
                    nearest_p = ps
            if not nearest_p or nearest_d > 180.0:
                continue

            # Verify same direction (terminus coordinates closer to our terminus than origin, or destination name match)
            dir_ok = False
            p_term = p_stops[-1]
            if own_term and own_orig:
                d_to_term = haversine_m(p_term["lat"], p_term["lng"], own_term["lat"], own_term["lng"])
                d_to_orig = haversine_m(p_term["lat"], p_term["lng"], own_orig["lat"], own_orig["lng"])
                if d_to_term <= 1200.0 and d_to_term < d_to_orig:
                    dir_ok = True
            if not dir_ok and _dest_tokens_overlap(route.get("dest_tc", ""), pr.get("dest_tc", "")):
                dir_ok = True
            if not dir_ok:
                continue

            if best_match is None or nearest_d < best_match[0]:
                best_match = (nearest_d, partner_op, pr["route_key"], nearest_p["stop_id"])

        res = (best_match[1], best_match[2], best_match[3]) if best_match else None
        with self._lock:
            self._joint_cache[jkey] = res
        return res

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

        # Auto-merge partner KMB<->CTB ETAs for joint-operated routes serving this stop
        if op in ("KMB", "CTB"):
            static_routes = self.db.get_routes_at_stop(op, stop_id)
            joint_targets: List[Tuple[Dict[str, Any], Tuple[str, str, str]]] = []
            seen_rks = set()
            for sr in static_routes:
                rk = sr["route_key"]
                if rk in seen_rks:
                    continue
                seen_rks.add(rk)
                partner = self.find_joint_partner(op, rk, stop_id)
                if partner:
                    joint_targets.append((sr, partner))

            if joint_targets:
                by_rk: Dict[str, List[Dict[str, Any]]] = {}
                other_etas: List[Dict[str, Any]] = []
                joint_rk_set = {sr["route_key"] for sr, _ in joint_targets}
                for e in etas:
                    if e.get("route_key") in joint_rk_set:
                        by_rk.setdefault(e["route_key"], []).append(e)
                    else:
                        other_etas.append(e)

                with ThreadPoolExecutor(max_workers=min(6, len(joint_targets))) as pool:
                    futs = {
                        pool.submit(
                            self.get_route_stop_etas,
                            partner[0],
                            partner[1],
                            partner[2],
                            bypass_cache,
                            False,
                        ): (sr, partner)
                        for sr, partner in joint_targets
                    }
                    for fut, (sr, partner) in futs.items():
                        try:
                            p_etas = fut.result()
                        except Exception:
                            p_etas = []
                        merged = _merge_joint_etas(
                            op,
                            sr["route_key"],
                            sr["direction"],
                            stop_id,
                            by_rk.get(sr["route_key"], []),
                            partner[0],
                            p_etas,
                        )
                        other_etas.extend(merged)
                etas = other_etas

        etas = _sort_etas(etas)
        self._set_cached(cache_key, etas)
        return etas

    def get_route_stop_etas(
        self,
        operator: str,
        route_key: str,
        stop_id: str,
        bypass_cache: bool = False,
        include_joint: bool = True,
        expected_seq: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        op = operator.upper()
        cache_key = f"rs:{op}:{route_key}:{stop_id}:{'j' if include_joint else 's'}:{expected_seq if expected_seq is not None else 'any'}"
        if not bypass_cache:
            cached = self._get_cached(cache_key)
            if cached is not None:
                return cached

        route = self.db.get_route(op, route_key)
        partner = self.find_joint_partner(op, route_key, stop_id) if (include_joint and op in ("KMB", "CTB")) else None

        def _fetch_single() -> List[Dict[str, Any]]:
            try:
                if op == "KMB":
                    parts = route_key.split(":")
                    rc = route["route_code"] if route else parts[0]
                    direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
                    st = route["service_type"] if route else (parts[2] if len(parts) > 2 else "1")
                    return kmb.get_route_stop_etas(stop_id, rc, direction, st, expected_seq=expected_seq)
                if op == "CTB":
                    parts = route_key.split(":")
                    rc = route["route_code"] if route else parts[0]
                    direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
                    return ctb.get_route_stop_etas(stop_id, rc, direction)
                if op == "GMB":
                    cur_route = route
                    stops = self.db.get_route_stops("GMB", route_key) if cur_route else []
                    if (not cur_route or not stops) and ":" in route_key:
                        parts = route_key.split(":", 1)
                        if parts[0].isdigit() and parts[1].isdigit():
                            gmb.hydrate_route_by_id(self.db, int(parts[0]), fetch_coords=False)
                            cur_route = self.db.get_route("GMB", route_key)
                            stops = self.db.get_route_stops("GMB", route_key)
                    if cur_route:
                        rid = cur_route["extra"].get("route_id")
                        rseq = cur_route["extra"].get("route_seq", 1)
                        match = next((s for s in stops if s["stop_id"] == str(stop_id)), None)
                        if rid and match:
                            return gmb.get_route_stop_etas(
                                int(rid),
                                int(rseq),
                                int(match["seq"]),
                                str(stop_id),
                                route_code=cur_route["route_code"],
                                dest_tc=cur_route["dest_tc"],
                                dest_en=cur_route["dest_en"],
                            )
                    return []
                if op == "MTR":
                    parts = route_key.split(":")
                    line = route["route_code"] if route else parts[0]
                    direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "UT")
                    return mtr.get_line_station_etas(line, stop_id, direction_filter=direction, db=self.db)
                if op == "LRT":
                    parts = route_key.split(":")
                    rno = route["route_code"] if route else parts[0]
                    dest_tc = route["dest_tc"] if route else None
                    res_lrt = lrt.get_stop_etas(stop_id, route_filter=rno, dest_filter_tc=dest_tc)
                    if not res_lrt and dest_tc:
                        res_lrt = lrt.get_stop_etas(stop_id, route_filter=rno, dest_filter_tc=None)
                    return res_lrt
                if op == "MTR_BUS":
                    parts = route_key.split(":")
                    rc = route["route_code"] if route else parts[0].split("-")[0]
                    direction = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
                    dest_tc = route["dest_tc"] if route else ""
                    dest_en = route["dest_en"] if route else ""
                    return mtr_bus.get_route_stop_etas(
                        rc,
                        stop_id,
                        direction=direction,
                        route_key=route_key,
                        dest_tc=dest_tc,
                        dest_en=dest_en,
                    )
            except Exception:
                return []
            return []

        if partner:
            with ThreadPoolExecutor(max_workers=2) as pool:
                f_primary = pool.submit(_fetch_single)
                f_partner = pool.submit(
                    self.get_route_stop_etas,
                    partner[0],
                    partner[1],
                    partner[2],
                    bypass_cache,
                    False,
                )
                primary_etas = f_primary.result()
                try:
                    partner_etas = f_partner.result()
                except Exception:
                    partner_etas = []
            parts = route_key.split(":")
            primary_dir = route["direction"] if route else (parts[1] if len(parts) > 1 else "O")
            etas = _merge_joint_etas(op, route_key, primary_dir, stop_id, primary_etas, partner[0], partner_etas)
        else:
            etas = _sort_etas(_fetch_single())

        self._set_cached(cache_key, etas)
        return etas


def _sort_etas(etas: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    def _sort_key(e: Dict[str, Any]):
        iso = e.get("eta_iso")
        ts = 9e18
        if iso:
            try:
                ts = datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
            except Exception:
                ts = 9e18
        return (
            e.get("eta_min") is None and ts == 9e18,
            ts if ts < 9e18 else float(e.get("eta_min") if e.get("eta_min") is not None else 99999),
            e.get("eta_min") if e.get("eta_min") is not None else 99999,
            e.get("seq", 99),
        )

    return sorted(etas, key=_sort_key)
