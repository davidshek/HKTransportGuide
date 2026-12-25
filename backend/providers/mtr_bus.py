"""MTR Bus provider adapter (rt.data.gov.hk + opendata.mtr.com.hk)."""

from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from datetime import datetime, timedelta
import io
import json
from typing import Any, Dict, List, Optional, Tuple

from ..config import URLS
from ..db import Database
from ..http_client import get_text, post_json
from .base import make_eta, now_hk


def sync_static(db: Database) -> Dict[str, int]:
    db.update_sync_meta("MTR_BUS", "syncing", 0, 2)
    try:
        routes_text = get_text(URLS["mtr_bus_routes_csv"], timeout=25.0)
        route_meta: Dict[str, Dict[str, str]] = {}
        for r in csv.DictReader(io.StringIO(routes_text)):
            ref_id = (r.get("REFERENCE_ID") or r.get("ROUTE_ID") or "").strip()
            rid = (r.get("ROUTE_ID") or "").strip()
            if not rid:
                continue
            route_meta[ref_id] = {
                "route_id": rid,
                "name_tc": (r.get("ROUTE_NAME_CHI") or "").strip(),
                "name_en": (r.get("ROUTE_NAME_ENG") or "").strip(),
                "is_circular": (r.get("IS_CIRCULAR") or "0").strip(),
            }

        stops_text = get_text(URLS["mtr_bus_stops_csv"], timeout=25.0)
        stop_rows_map: Dict[str, Tuple[str, str, str, str, Optional[float], Optional[float], str]] = {}
        grouped_stops: Dict[Tuple[str, str, str], List[Tuple[int, str, str, str]]] = {}

        for row in csv.DictReader(io.StringIO(stops_text)):
            rid = (row.get("ROUTE_ID") or "").strip()
            ref_id = (row.get("REFERENCE_ID") or rid).strip()
            direction = (row.get("DIRECTION") or "O").strip().upper()
            sid = (row.get("STATION_ID") or "").strip()
            ntc = (row.get("STATION_NAME_CHI") or "").strip()
            nen = (row.get("STATION_NAME_ENG") or "").strip()
            seq_raw = (row.get("STATION_SEQNO") or "").strip()
            lat = _to_float(row.get("STATION_LATITUDE"))
            lng = _to_float(row.get("STATION_LONGITUDE"))
            if not rid or not sid:
                continue
            try:
                seq = int(round(float(seq_raw)))
            except ValueError:
                continue
            stop_rows_map[sid] = (
                "MTR_BUS",
                sid,
                ntc,
                nen,
                lat,
                lng,
                json.dumps({"route_id": rid, "direction": direction}),
            )
            grouped_stops.setdefault((rid, ref_id, direction), []).append((seq, sid, ntc, nen))

        db.upsert_stops(list(stop_rows_map.values()))
        db.update_sync_meta("MTR_BUS", "syncing", 1, 2)

        route_rows = []
        rs_rows = []
        for (rid, ref_id, direction), items in grouped_stops.items():
            items.sort(key=lambda x: x[0])
            rk = f"{ref_id}:{direction}"
            orig_tc, orig_en = items[0][2], items[0][3]
            dest_tc, dest_en = items[-1][2], items[-1][3]
            meta = route_meta.get(ref_id, {})
            route_rows.append(
                (
                    "MTR_BUS",
                    rk,
                    rid,
                    direction,
                    ref_id,
                    orig_tc,
                    orig_en,
                    dest_tc,
                    dest_en,
                    json.dumps(meta, ensure_ascii=False),
                )
            )
            for idx, (_, sid, _, _) in enumerate(items, start=1):
                rs_rows.append(("MTR_BUS", rk, idx, sid))

        db.upsert_routes(route_rows)
        db.replace_operator_route_stops("MTR_BUS", rs_rows)
        db.update_sync_meta("MTR_BUS", "ready", len(stop_rows_map), len(stop_rows_map))
        return {"stops": len(stop_rows_map), "routes": len(route_rows), "route_stops": len(rs_rows)}
    except Exception as exc:
        db.update_sync_meta("MTR_BUS", "error", 0, 2, str(exc))
        raise


def parse_schedule_payload(
    payload: Dict[str, Any],
    route_code: str,
    stop_id_filter: Optional[str] = None,
    dest_tc: str = "",
    dest_en: str = "",
    route_key: Optional[str] = None,
    direction: str = "O",
    ref_now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    if not payload:
        return []
    now = ref_now or now_hk()
    out: List[Dict[str, Any]] = []
    for bs in payload.get("busStop") or []:
        bs_id = str(bs.get("busStopId") or "").strip()
        if stop_id_filter and bs_id != stop_id_filter:
            continue
        inferred_dir = "I" if "-D" in bs_id else ("O" if "-U" in bs_id else direction)
        rk = route_key or f"{route_code}:{inferred_dir}"
        for idx, b in enumerate(bs.get("bus") or [], start=1):
            arr_s = _to_int(b.get("arrivalTimeInSecond"))
            dep_s = _to_int(b.get("departureTimeInSecond"))
            # Live API uses 108000 sentinel when showing terminal departure time instead of arrival time
            sec: Optional[int] = None
            text_rmk = ""
            if arr_s is not None and 0 <= arr_s < 86400:
                sec = arr_s
                text_rmk = (b.get("arrivalTimeText") or "").strip()
            elif dep_s is not None and 0 <= dep_s < 86400:
                sec = dep_s
                text_rmk = (b.get("departureTimeText") or "").strip()
            eta_min = max(0, int(round(sec / 60.0))) if sec is not None else None
            eta_iso = (now + timedelta(seconds=sec)).isoformat() if sec is not None else None
            sched_flag = str(b.get("isScheduled", "0")) == "1"
            rmk_tc = (b.get("busRemark") or ("原定班次" if sched_flag else "") or "").strip()
            rmk_en = "Scheduled" if sched_flag else ""
            out.append(
                make_eta(
                    operator="MTR_BUS",
                    route_code=route_code,
                    route_key=rk,
                    direction=inferred_dir,
                    stop_id=bs_id,
                    dest_tc=dest_tc,
                    dest_en=dest_en,
                    eta_iso=eta_iso,
                    eta_min=eta_min,
                    remark_tc=rmk_tc or text_rmk,
                    remark_en=rmk_en,
                    seq=idx,
                )
            )
    return out


def get_route_stop_etas(
    route_code: str,
    stop_id: str,
    direction: str = "O",
    route_key: Optional[str] = None,
    dest_tc: str = "",
    dest_en: str = "",
) -> List[Dict[str, Any]]:
    payload = post_json(
        URLS["mtr_bus_eta"],
        {"language": "zh", "routeName": route_code},
        timeout=12.0,
        retries=1,
    )
    return parse_schedule_payload(
        payload,
        route_code=route_code,
        stop_id_filter=stop_id,
        dest_tc=dest_tc,
        dest_en=dest_en,
        route_key=route_key,
        direction=direction,
    )


def get_stop_etas(stop_id: str, db: Database) -> List[Dict[str, Any]]:
    routes = db.get_routes_at_stop("MTR_BUS", stop_id)
    if not routes:
        return []
    out: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=min(4, len(routes))) as pool:
        futs = [
            pool.submit(
                get_route_stop_etas,
                r["route_code"],
                stop_id,
                r["direction"],
                r["route_key"],
                r["dest_tc"],
                r["dest_en"],
            )
            for r in routes
        ]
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


def _to_int(v: Any) -> Optional[int]:
    try:
        return int(v)
    except (TypeError, ValueError):
        return None
