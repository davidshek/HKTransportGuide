"""Green Minibus (GMB) provider adapter (https://data.etagmb.gov.hk)."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta
import json
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from ..config import URLS
from ..db import Database
from ..http_client import get_json
from .base import make_eta, now_hk, parse_iso_eta

BASE = URLS["gmb_base"]

REGION_LABELS = {
    "HKI": ("港島專線小巴", "HK Island GMB"),
    "KLN": ("九龍專線小巴", "Kowloon GMB"),
    "NT": ("新界專線小巴", "New Territories GMB"),
}


def sync_route_catalog(db: Database) -> int:
    """Fast Tier-1 catalog load: registers every GMB (region, route_code) in 1 HTTP call."""
    db.update_sync_meta("GMB", "syncing_routes", 0, 1)
    try:
        res = get_json(f"{BASE}/route", timeout=20.0, retries=2)
        by_region = (res.get("data") or {}).get("routes") or {}
        existing_routes = db.get_routes_for_operator("GMB")
        hydrated_pairs = {
            (r["extra"].get("region"), r["route_code"])
            for r in existing_routes
            if r["extra"].get("hydrated")
        }
        placeholders = []
        total = 0
        for region, codes in by_region.items():
            label_tc, label_en = REGION_LABELS.get(region, (region, region))
            for code in codes or []:
                total += 1
                if (region, code) in hydrated_pairs:
                    continue
                rk = f"CATALOG:{region}:{code}"
                placeholders.append(
                    (
                        "GMB",
                        rk,
                        str(code),
                        "1",
                        region,
                        label_tc,
                        label_en,
                        "點擊載入詳細方向",
                        "Tap to load directions",
                        json.dumps({"region": region, "hydrated": False}),
                    )
                )
        if placeholders:
            db.upsert_routes(placeholders)
        db.update_sync_meta("GMB", "routes_ready", len(hydrated_pairs), total)
        return total
    except Exception as exc:
        db.update_sync_meta("GMB", "error", 0, 1, str(exc))
        raise


def _ingest_route_variants(
    db: Database,
    variants: Sequence[Dict[str, Any]],
    fallback_region: str = "",
    fallback_route_code: str = "",
    fetch_coords: bool = True,
) -> List[Dict[str, Any]]:
    route_rows = []
    hydrated_keys: List[Tuple[str, int, int]] = []
    placeholders_to_remove: Set[str] = set()

    for v in variants or []:
        rid = v.get("route_id")
        if not rid:
            continue
        region = (v.get("region") or fallback_region or "").strip()
        route_code = str(v.get("route_code") or fallback_route_code or "").strip()
        desc_tc = (v.get("description_tc") or "").strip()
        desc_en = (v.get("description_en") or "").strip()
        for d in v.get("directions") or []:
            rseq = int(d.get("route_seq", 1))
            rk = f"{rid}:{rseq}"
            route_rows.append(
                (
                    "GMB",
                    rk,
                    route_code,
                    str(rseq),
                    region,
                    (d.get("orig_tc") or "").strip(),
                    (d.get("orig_en") or "").strip(),
                    (d.get("dest_tc") or "").strip(),
                    (d.get("dest_en") or "").strip(),
                    json.dumps(
                        {
                            "region": region,
                            "route_id": int(rid),
                            "route_seq": rseq,
                            "description_tc": desc_tc,
                            "description_en": desc_en,
                            "hydrated": True,
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            hydrated_keys.append((rk, int(rid), rseq))
        if region and route_code:
            placeholders_to_remove.add(f"CATALOG:{region}:{route_code}")

    if route_rows:
        db.upsert_routes(route_rows)
        for ph in placeholders_to_remove:
            _delete_placeholder(db, ph)

    all_stop_ids: List[str] = []
    for rk, rid, rseq in hydrated_keys:
        sids = sync_route_stops(db, rid, rseq, fetch_coords=False)
        all_stop_ids.extend(sids)

    if fetch_coords and all_stop_ids:
        ensure_stops_coords(db, all_stop_ids)

    return [db.get_route("GMB", rk) for rk, _, _ in hydrated_keys if db.get_route("GMB", rk)]


def hydrate_route_code(db: Database, region: str, route_code: str, fetch_coords: bool = True) -> List[Dict[str, Any]]:
    """Fetch full route_id, directions, and stops for a GMB (region, route_code)."""
    res = get_json(f"{BASE}/route/{region}/{route_code}", timeout=12.0, retries=1)
    variants = res.get("data") or []
    return _ingest_route_variants(
        db,
        variants,
        fallback_region=region,
        fallback_route_code=route_code,
        fetch_coords=fetch_coords,
    )


def hydrate_route_by_id(db: Database, route_id: int, fetch_coords: bool = True) -> List[Dict[str, Any]]:
    """Auto-hydrate a GMB route directly from its numeric route_id (e.g. 2008629)."""
    res = get_json(f"{BASE}/route/{int(route_id)}", timeout=15.0, retries=2)
    raw = res.get("data")
    variants = raw if isinstance(raw, list) else ([raw] if isinstance(raw, dict) else [])
    return _ingest_route_variants(db, variants, fetch_coords=fetch_coords)


def sync_route_stops(db: Database, route_id: int, route_seq: int, fetch_coords: bool = True) -> List[str]:
    rk = f"{route_id}:{route_seq}"
    res = get_json(f"{BASE}/route-stop/{route_id}/{route_seq}", timeout=15.0, retries=1)
    r_stops = (res.get("data") or {}).get("route_stops") or []
    stop_rows = []
    seq_pairs: List[Tuple[int, str]] = []
    sids: List[str] = []
    for item in r_stops:
        sid = str(item["stop_id"])
        seq = int(item["stop_seq"])
        seq_pairs.append((seq, sid))
        sids.append(sid)
        stop_rows.append(
            (
                "GMB",
                sid,
                (item.get("name_tc") or "").strip(),
                (item.get("name_en") or "").strip(),
                None,
                None,
                "{}",
            )
        )
    if stop_rows:
        db.upsert_stops(stop_rows)
    if seq_pairs:
        db.replace_route_stops("GMB", rk, seq_pairs)
    if fetch_coords and sids:
        ensure_stops_coords(db, sids)
    return sids


def ensure_stops_coords(db: Database, stop_ids: Sequence[str], max_workers: int = 8) -> int:
    missing: List[str] = []
    seen: Set[str] = set()
    for sid in stop_ids:
        if sid in seen:
            continue
        seen.add(sid)
        existing = db.get_stop("GMB", sid)
        if not existing or existing["lat"] is None:
            missing.append(sid)

    if not missing:
        return 0

    def _fetch_one(sid: str):
        try:
            res = get_json(f"{BASE}/stop/{sid}", timeout=12.0, retries=1)
            d = res.get("data") or {}
            wgs = (d.get("coordinates") or {}).get("wgs84") or {}
            lat = wgs.get("latitude")
            lng = wgs.get("longitude")
            if lat is None or lng is None:
                return None
            return ("GMB", sid, "", "", float(lat), float(lng), "{}")
        except Exception:
            return None

    fetched = []
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = [pool.submit(_fetch_one, sid) for sid in missing]
        for fut in as_completed(futs):
            row = fut.result()
            if row:
                fetched.append(row)
    if fetched:
        db.upsert_stops(fetched)
    return len(fetched)


def parse_route_stop_eta_payload(
    data: Dict[str, Any],
    route_id: int,
    route_seq: int,
    stop_id: str,
    route_code: str = "",
    dest_tc: str = "",
    dest_en: str = "",
    ref_now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    now = ref_now or now_hk()
    if not data or not data.get("enabled", True):
        return []
    rk = f"{route_id}:{route_seq}"
    out: List[Dict[str, Any]] = []
    for it in data.get("eta") or []:
        eta_iso, parsed_min = parse_iso_eta(it.get("timestamp"), ref_now=now)
        diff = it.get("diff")
        eta_min = int(diff) if isinstance(diff, (int, float)) else parsed_min
        if eta_iso is None and eta_min is not None:
            eta_iso = (now + timedelta(minutes=eta_min)).isoformat()
        out.append(
            make_eta(
                operator="GMB",
                route_code=route_code or str(route_id),
                route_key=rk,
                direction=str(route_seq),
                stop_id=str(data.get("stop_id") or stop_id),
                dest_tc=dest_tc,
                dest_en=dest_en,
                eta_iso=eta_iso,
                eta_min=eta_min,
                remark_tc=it.get("remarks_tc") or "",
                remark_en=it.get("remarks_en") or "",
                seq=int(it.get("eta_seq") or 1),
            )
        )
    return out


def get_route_stop_etas(
    route_id: int,
    route_seq: int,
    stop_seq: int,
    stop_id: str,
    route_code: str = "",
    dest_tc: str = "",
    dest_en: str = "",
) -> List[Dict[str, Any]]:
    res = get_json(f"{BASE}/eta/route-stop/{route_id}/{route_seq}/{stop_seq}", timeout=12.0, retries=1)
    return parse_route_stop_eta_payload(
        res.get("data") or {},
        route_id=route_id,
        route_seq=route_seq,
        stop_id=stop_id,
        route_code=route_code,
        dest_tc=dest_tc,
        dest_en=dest_en,
    )


def get_stop_etas(stop_id: str, db: Database) -> List[Dict[str, Any]]:
    res = get_json(f"{BASE}/eta/stop/{stop_id}", timeout=12.0, retries=1)
    items = res.get("data") or []
    out: List[Dict[str, Any]] = []
    for entry in items:
        rid = entry.get("route_id")
        rseq = entry.get("route_seq", 1)
        if not rid:
            continue
        rk = f"{rid}:{rseq}"
        route_row = db.get_route("GMB", rk)
        rc = route_row["route_code"] if route_row else str(rid)
        dest_tc = route_row["dest_tc"] if route_row else ""
        dest_en = route_row["dest_en"] if route_row else ""
        out.extend(
            parse_route_stop_eta_payload(
                entry,
                route_id=int(rid),
                route_seq=int(rseq),
                stop_id=str(stop_id),
                route_code=rc,
                dest_tc=dest_tc,
                dest_en=dest_en,
            )
        )
    return out


def _delete_placeholder(db: Database, route_key: str) -> None:
    with db._write_lock:
        conn = db.connect()
        try:
            conn.execute("DELETE FROM routes WHERE operator = 'GMB' AND route_key = ?", (route_key,))
            conn.commit()
        finally:
            conn.close()
