"""KMB & LWB provider adapter (https://data.etabus.gov.hk/v1/transport/kmb)."""

from datetime import datetime
import json
import time
from typing import Any, Dict, List, Optional, Tuple

from ..config import URLS
from ..db import Database
from ..http_client import get_json
from .base import make_eta, now_hk, parse_iso_eta

BASE = URLS["kmb_base"]


def make_route_key(route: str, bound: str, service_type: str) -> str:
    return f"{route}:{bound}:{service_type}"


def sync_static(db: Database, force: bool = False) -> Dict[str, int]:
    db.update_sync_meta("KMB", "syncing", 0, 3)
    try:
        counts = db.count_operator_records("KMB")
        stops_n = counts["stops"]
        routes_n = counts["routes"]

        if force or stops_n == 0:
            stops_res = get_json(f"{BASE}/stop", timeout=25.0)
            stop_rows = []
            for s in stops_res.get("data", []) or []:
                lat = _to_float(s.get("lat"))
                lng = _to_float(s.get("long"))
                stop_rows.append(
                    (
                        "KMB",
                        str(s["stop"]),
                        (s.get("name_tc") or "").strip(),
                        (s.get("name_en") or "").strip(),
                        lat,
                        lng,
                        "{}",
                    )
                )
            db.upsert_stops(stop_rows)
            stops_n = len(stop_rows)
            time.sleep(1.5)
        db.update_sync_meta("KMB", "syncing", 1, 3)

        if force or routes_n == 0:
            routes_res = get_json(f"{BASE}/route/", timeout=25.0)
            route_rows = []
            for r in routes_res.get("data", []) or []:
                route = str(r["route"]).strip()
                bound = str(r.get("bound", "O")).strip().upper()
                st = str(r.get("service_type", "1")).strip()
                rk = make_route_key(route, bound, st)
                route_rows.append(
                    (
                        "KMB",
                        rk,
                        route,
                        bound,
                        st,
                        (r.get("orig_tc") or "").strip(),
                        (r.get("orig_en") or "").strip(),
                        (r.get("dest_tc") or "").strip(),
                        (r.get("dest_en") or "").strip(),
                        json.dumps({"co": r.get("co", "KMB")}),
                    )
                )
            db.upsert_routes(route_rows)
            routes_n = len(route_rows)
            time.sleep(1.5)
        db.update_sync_meta("KMB", "syncing", 2, 3)

        rs_res = get_json(f"{BASE}/route-stop", timeout=30.0)
        rs_rows = []
        for item in rs_res.get("data", []) or []:
            route = str(item["route"]).strip()
            bound = str(item.get("bound", "O")).strip().upper()
            st = str(item.get("service_type", "1")).strip()
            rk = make_route_key(route, bound, st)
            try:
                seq = int(item["seq"])
            except Exception:
                continue
            rs_rows.append(("KMB", rk, seq, str(item["stop"])))
        db.replace_operator_route_stops("KMB", rs_rows)
        db.update_sync_meta("KMB", "ready", stops_n, stops_n)
        return {"stops": stops_n, "routes": routes_n, "route_stops": len(rs_rows)}
    except Exception as exc:
        db.update_sync_meta("KMB", "error", 0, 3, str(exc))
        raise


def parse_eta_payload(
    items: List[Dict[str, Any]],
    stop_id: str,
    direction_filter: Optional[str] = None,
    ref_now: Optional[datetime] = None,
    expected_seq: Optional[int] = None,
) -> List[Dict[str, Any]]:
    now = ref_now or now_hk()
    filtered_items = []
    for it in items or []:
        direction = str(it.get("dir", "")).upper()
        if direction_filter and direction != direction_filter.upper():
            continue
        filtered_items.append(it)
    if expected_seq is not None:
        distinct_seqs = {int(it.get("seq") or 0) for it in filtered_items if int(it.get("seq") or 0) > 0}
        if len(distinct_seqs) > 1 and int(expected_seq) in distinct_seqs:
            filtered_items = [it for it in filtered_items if int(it.get("seq") or 0) == int(expected_seq)]

    out: List[Dict[str, Any]] = []
    for it in filtered_items:
        direction = str(it.get("dir", "")).upper()
        route = str(it.get("route", "")).strip()
        st = str(it.get("service_type", "1")).strip()
        rk = make_route_key(route, direction, st)
        eta_iso, eta_min = parse_iso_eta(it.get("eta"), ref_now=now)
        out.append(
            make_eta(
                operator="KMB",
                route_code=route,
                route_key=rk,
                direction=direction,
                stop_id=str(it.get("stop") or stop_id),
                dest_tc=it.get("dest_tc") or "",
                dest_en=it.get("dest_en") or "",
                eta_iso=eta_iso,
                eta_min=eta_min,
                remark_tc=it.get("rmk_tc") or "",
                remark_en=it.get("rmk_en") or "",
                seq=int(it.get("eta_seq") or 1),
            )
        )
    return out


def sync_single_route_stops(db: Database, route_code: str, direction: str, service_type: str = "1") -> List[Dict[str, Any]]:
    """On-demand fallback to fetch stops for a single KMB route."""
    dir_word = "outbound" if direction.upper() == "O" else "inbound"
    rk = make_route_key(route_code, direction.upper(), service_type)
    res = get_json(f"{BASE}/route-stop/{route_code}/{dir_word}/{service_type}", timeout=15.0, retries=1)
    pairs: List[Tuple[int, str]] = []
    for item in res.get("data", []) or []:
        try:
            pairs.append((int(item["seq"]), str(item["stop"])))
        except Exception:
            continue
    if pairs:
        db.replace_route_stops("KMB", rk, pairs)
    return db.get_route_stops("KMB", rk)


def get_stop_etas(stop_id: str, db: Optional[Database] = None) -> List[Dict[str, Any]]:
    res = get_json(f"{BASE}/stop-eta/{stop_id}", timeout=12.0, retries=1)
    return parse_eta_payload(res.get("data", []), stop_id=stop_id)


def get_route_stop_etas(
    stop_id: str,
    route_code: str,
    direction: str,
    service_type: str = "1",
    expected_seq: Optional[int] = None,
) -> List[Dict[str, Any]]:
    res = get_json(f"{BASE}/eta/{stop_id}/{route_code}/{service_type}", timeout=12.0, retries=1)
    return parse_eta_payload(
        res.get("data", []),
        stop_id=stop_id,
        direction_filter=direction,
        expected_seq=expected_seq,
    )


def get_route_all_etas(
    route_code: str,
    direction: str,
    service_type: str = "1",
) -> Dict[int, List[Dict[str, Any]]]:
    """Fetch live ETAs for every stop along a KMB route in 1 single API call, keyed by stop seq."""
    res = get_json(f"{BASE}/route-eta/{route_code}/{service_type}", timeout=15.0, retries=1)
    now = now_hk()
    by_seq: Dict[int, List[Dict[str, Any]]] = {}
    for it in res.get("data", []) or []:
        if str(it.get("dir", "")).upper() != direction.upper():
            continue
        try:
            seq_num = int(it.get("seq") or 0)
        except ValueError:
            continue
        if seq_num <= 0:
            continue
        eta_iso, eta_min = parse_iso_eta(it.get("eta"), ref_now=now)
        by_seq.setdefault(seq_num, []).append(
            make_eta(
                operator="KMB",
                route_code=route_code,
                route_key=make_route_key(route_code, direction.upper(), service_type),
                direction=direction.upper(),
                stop_id="",
                dest_tc=it.get("dest_tc") or "",
                dest_en=it.get("dest_en") or "",
                eta_iso=eta_iso,
                eta_min=eta_min,
                remark_tc=it.get("rmk_tc") or "",
                remark_en=it.get("rmk_en") or "",
                seq=int(it.get("eta_seq") or 1),
            )
        )
    return by_seq


def _to_float(v: Any) -> Optional[float]:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None
