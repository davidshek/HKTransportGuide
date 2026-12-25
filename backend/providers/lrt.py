"""MTR Light Rail (LRT) provider adapter (rt.data.gov.hk + opendata.mtr.com.hk)."""

from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from datetime import datetime, timedelta
import io
import json
from typing import Any, Dict, List, Optional, Tuple

from ..config import DATA_DIR, URLS
from ..db import Database
from ..http_client import get_json, get_text
from .base import make_eta, now_hk, parse_lrt_minutes, resolve_station_coords


def _load_cached_lrt_coords() -> Dict[str, Tuple[float, float]]:
    path = DATA_DIR / "rail_coords.json"
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return {k: (float(v[0]), float(v[1])) for k, v in (raw.get("LRT") or {}).items()}
    except Exception:
        return {}


def sync_static(db: Database) -> Dict[str, int]:
    db.update_sync_meta("LRT", "syncing", 0, 2)
    try:
        text = get_text(URLS["lrt_routes_csv"], timeout=25.0)
        reader = csv.DictReader(io.StringIO(text))

        stops_meta: Dict[str, Tuple[str, str, str]] = {}
        route_dir_stops: Dict[Tuple[str, str], List[Tuple[int, str]]] = {}

        for row in reader:
            line = (row.get("Line Code") or "").strip()
            direction = (row.get("Direction") or "").strip()
            stop_code = (row.get("Stop Code") or "").strip()
            stop_id = (row.get("Stop ID") or "").strip()
            name_tc = (row.get("Chinese Name") or "").strip()
            name_en = (row.get("English Name") or "").strip()
            seq_raw = (row.get("Sequence") or "").strip()
            if not line or not direction or not stop_id:
                continue
            try:
                seq = int(round(float(seq_raw)))
            except ValueError:
                continue
            stops_meta[stop_id] = (name_tc, name_en, stop_code)
            route_dir_stops.setdefault((line, direction), []).append((seq, stop_id))

        file_coords = _load_cached_lrt_coords()
        existing_coords: Dict[str, Tuple[float, float]] = {}
        missing_stops: List[Tuple[str, str, str]] = []
        for sid, (ntc, nen, _) in stops_meta.items():
            ex = db.get_stop("LRT", sid)
            if ex and ex["lat"] is not None and ex["lng"] is not None:
                existing_coords[sid] = (ex["lat"], ex["lng"])
            elif sid in file_coords:
                existing_coords[sid] = file_coords[sid]
            else:
                missing_stops.append((sid, ntc, nen))

        if missing_stops:
            with ThreadPoolExecutor(max_workers=8) as pool:
                futs = {
                    pool.submit(resolve_station_coords, ntc, nen, "lrt"): sid
                    for sid, ntc, nen in missing_stops
                }
                for fut in as_completed(futs):
                    sid = futs[fut]
                    try:
                        coords = fut.result()
                        if coords:
                            existing_coords[sid] = coords
                    except Exception:
                        continue

        stop_rows = []
        for sid, (ntc, nen, scode) in stops_meta.items():
            coords = existing_coords.get(sid)
            stop_rows.append(
                (
                    "LRT",
                    sid,
                    f"{ntc} (輕鐵)",
                    f"{nen} (Light Rail)",
                    coords[0] if coords else None,
                    coords[1] if coords else None,
                    json.dumps({"stop_code": scode, "short_tc": ntc, "short_en": nen}, ensure_ascii=False),
                )
            )
        db.upsert_stops(stop_rows)
        db.update_sync_meta("LRT", "syncing", 1, 2)

        route_rows = []
        rs_rows = []
        for (line, direction), seq_list in route_dir_stops.items():
            seq_list.sort(key=lambda x: x[0])
            rk = f"{line}:{direction}"
            orig_tc, orig_en, _ = stops_meta.get(seq_list[0][1], ("", "", ""))
            dest_tc, dest_en, _ = stops_meta.get(seq_list[-1][1], ("", "", ""))
            route_rows.append(
                (
                    "LRT",
                    rk,
                    line,
                    direction,
                    "1",
                    orig_tc,
                    orig_en,
                    dest_tc,
                    dest_en,
                    "{}",
                )
            )
            for idx, (_, sid) in enumerate(seq_list, start=1):
                rs_rows.append(("LRT", rk, idx, sid))

        db.upsert_routes(route_rows)
        db.replace_operator_route_stops("LRT", rs_rows)
        db.update_sync_meta("LRT", "ready", len(stop_rows), len(stop_rows))
        return {"stops": len(stop_rows), "routes": len(route_rows), "route_stops": len(rs_rows)}
    except Exception as exc:
        db.update_sync_meta("LRT", "error", 0, 2, str(exc))
        raise


def parse_schedule_payload(
    payload: Dict[str, Any],
    stop_id: str,
    route_filter: Optional[str] = None,
    dest_filter_tc: Optional[str] = None,
    ref_now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    if not payload or payload.get("status") == 0:
        return []
    now = ref_now or now_hk()
    out: List[Dict[str, Any]] = []
    seq_counters: Dict[Tuple[str, str], int] = {}

    for plat in payload.get("platform_list") or []:
        plat_id = str(plat.get("platform_id", ""))
        for item in plat.get("route_list") or []:
            rno = str(item.get("route_no") or "").strip()
            if not rno:
                continue
            if route_filter and rno.upper() != route_filter.upper():
                continue
            dest_tc = (item.get("dest_ch") or "").strip()
            dest_en = (item.get("dest_en") or "").strip()
            if dest_filter_tc and dest_tc and dest_filter_tc not in dest_tc and dest_tc not in dest_filter_tc:
                continue
            eta_min = parse_lrt_minutes(item.get("time_en") or "", item.get("time_ch") or "")
            eta_iso = (now + timedelta(minutes=eta_min)).isoformat() if eta_min is not None else None
            key = (rno, dest_tc)
            seq_counters[key] = seq_counters.get(key, 0) + 1
            tlen = item.get("train_length")
            out.append(
                make_eta(
                    operator="LRT",
                    route_code=rno,
                    route_key=f"{rno}:1",
                    direction="1",
                    stop_id=str(stop_id),
                    dest_tc=dest_tc,
                    dest_en=dest_en,
                    eta_iso=eta_iso,
                    eta_min=eta_min,
                    platform=plat_id or None,
                    train_length=int(tlen) if isinstance(tlen, (int, float)) else None,
                    remark_tc=(item.get("routeRemarkChi2") or item.get("time_ch") or "").strip(),
                    remark_en=(item.get("routeRemarkEng2") or item.get("time_en") or "").strip(),
                    seq=seq_counters[key],
                )
            )
    return out


def get_stop_etas(
    stop_id: str,
    route_filter: Optional[str] = None,
    dest_filter_tc: Optional[str] = None,
) -> List[Dict[str, Any]]:
    url = f"{URLS['lrt_eta']}?station_id={stop_id}"
    payload = get_json(url, timeout=12.0, retries=1)
    return parse_schedule_payload(
        payload,
        stop_id=str(stop_id),
        route_filter=route_filter,
        dest_filter_tc=dest_filter_tc,
    )
