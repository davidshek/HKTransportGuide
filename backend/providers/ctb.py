"""Citybus (CTB) v2 provider adapter (https://rt.data.gov.hk/v2/transport/citybus)."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import json
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from ..config import URLS
from ..db import Database
from ..http_client import get_json
from .base import make_eta, now_hk, parse_iso_eta

BASE = URLS["ctb_base"]


def make_route_key(route: str, direction: str) -> str:
    return f"{route}:{direction}:1"


def sync_routes(db: Database) -> int:
    db.update_sync_meta("CTB", "syncing_routes", 0, 1)
    try:
        res = get_json(f"{BASE}/route/CTB", timeout=35.0, retries=2)
        route_rows = []
        for r in res.get("data", []) or []:
            code = str(r.get("route", "")).strip()
            if not code:
                continue
            orig_tc = (r.get("orig_tc") or "").strip()
            orig_en = (r.get("orig_en") or "").strip()
            dest_tc = (r.get("dest_tc") or "").strip()
            dest_en = (r.get("dest_en") or "").strip()
            # Outbound: orig -> dest
            route_rows.append(
                (
                    "CTB",
                    make_route_key(code, "O"),
                    code,
                    "O",
                    "1",
                    orig_tc,
                    orig_en,
                    dest_tc,
                    dest_en,
                    json.dumps({"co": "CTB"}),
                )
            )
            # Inbound: dest -> orig
            route_rows.append(
                (
                    "CTB",
                    make_route_key(code, "I"),
                    code,
                    "I",
                    "1",
                    dest_tc,
                    dest_en,
                    orig_tc,
                    orig_en,
                    json.dumps({"co": "CTB"}),
                )
            )
        db.upsert_routes(route_rows)
        db.update_sync_meta("CTB", "routes_ready", 0, len(route_rows))
        return len(route_rows)
    except Exception as exc:
        db.update_sync_meta("CTB", "error", 0, 1, str(exc))
        raise


def sync_route_stops(db: Database, route_code: str, direction: str, fetch_stop_meta: bool = True) -> List[Dict[str, Any]]:
    """Fetch and cache stops for a single CTB route + direction (on-demand cache-through)."""
    direction = direction.upper()
    rk = make_route_key(route_code, direction)
    dir_word = "outbound" if direction == "O" else "inbound"
    res = get_json(f"{BASE}/route-stop/CTB/{route_code}/{dir_word}", timeout=15.0, retries=1)
    data = res.get("data", []) or []
    seq_pairs: List[Tuple[int, str]] = []
    stop_ids: List[str] = []
    for item in data:
        sid = str(item.get("stop", "")).strip()
        if not sid:
            continue
        try:
            seq = int(item["seq"])
        except Exception:
            continue
        seq_pairs.append((seq, sid))
        stop_ids.append(sid)

    if seq_pairs:
        db.replace_route_stops("CTB", rk, seq_pairs)
        if fetch_stop_meta:
            ensure_stops_metadata(db, stop_ids)
    return db.get_route_stops("CTB", rk)


def ensure_stops_metadata(db: Database, stop_ids: Sequence[str], max_workers: int = 8) -> int:
    missing: List[str] = []
    seen: Set[str] = set()
    for sid in stop_ids:
        if sid in seen:
            continue
        seen.add(sid)
        existing = db.get_stop("CTB", sid)
        if not existing or existing["lat"] is None:
            missing.append(sid)

    if not missing:
        return 0

    def _fetch_one(sid: str):
        try:
            res = get_json(f"{BASE}/stop/{sid}", timeout=12.0, retries=1)
            d = res.get("data") or {}
            if not d:
                return None
            return (
                "CTB",
                sid,
                (d.get("name_tc") or "").strip(),
                (d.get("name_en") or "").strip(),
                _to_float(d.get("lat")),
                _to_float(d.get("long")),
                "{}",
            )
        except Exception:
            return None

    fetched = []
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [pool.submit(_fetch_one, sid) for sid in missing]
        for fut in as_completed(futures):
            row = fut.result()
            if row:
                fetched.append(row)
    if fetched:
        db.upsert_stops(fetched)
    return len(fetched)


def parse_eta_payload(
    items: List[Dict[str, Any]],
    stop_id: str,
    route_code: str,
    direction_filter: Optional[str] = None,
    ref_now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    now = ref_now or now_hk()
    out: List[Dict[str, Any]] = []
    for it in items or []:
        direction = str(it.get("dir", "")).upper()
        if direction_filter and direction and direction != direction_filter.upper():
            continue
        rc = str(it.get("route") or route_code).strip()
        rk = make_route_key(rc, direction or (direction_filter or "O"))
        eta_iso, eta_min = parse_iso_eta(it.get("eta"), ref_now=now)
        out.append(
            make_eta(
                operator="CTB",
                route_code=rc,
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


def get_route_stop_etas(stop_id: str, route_code: str, direction: Optional[str] = None) -> List[Dict[str, Any]]:
    res = get_json(f"{BASE}/eta/CTB/{stop_id}/{route_code}", timeout=12.0, retries=1)
    return parse_eta_payload(res.get("data", []), stop_id=stop_id, route_code=route_code, direction_filter=direction)


def get_stop_etas(stop_id: str, db: Database) -> List[Dict[str, Any]]:
    routes = db.get_routes_at_stop("CTB", stop_id)
    unique_codes = list(dict.fromkeys(r["route_code"] for r in routes))
    if not unique_codes:
        return []
    out: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=min(6, len(unique_codes))) as pool:
        futs = {pool.submit(get_route_stop_etas, stop_id, code, None): code for code in unique_codes[:16]}
        for fut in as_completed(futs):
            try:
                out.extend(fut.result())
            except Exception:
                continue
    return out


def _to_float(v: Any) -> Optional[float]:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None
