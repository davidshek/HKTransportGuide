"""MTR Heavy Rail provider adapter (rt.data.gov.hk + opendata.mtr.com.hk)."""

from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from datetime import datetime, timedelta
import io
import json
from typing import Any, Dict, List, Optional, Tuple

from ..config import DATA_DIR, MTR_LINES, URLS
from ..db import Database
from ..http_client import get_json, get_text
from .base import make_eta, now_hk, parse_iso_eta, resolve_station_coords


def _load_cached_rail_coords() -> Dict[str, Tuple[float, float]]:
    path = DATA_DIR / "rail_coords.json"
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return {k: (float(v[0]), float(v[1])) for k, v in (raw.get("MTR") or {}).items()}
    except Exception:
        return {}


def direction_to_api_key(direction: str) -> str:
    """Map MTR CSV direction (e.g., UT, DT, LMC-UT, TKS-DT) to API 'UP' or 'DOWN'."""
    d = direction.upper()
    if d.endswith("UT") or d == "UP":
        return "UP"
    return "DOWN"


def sync_static(db: Database) -> Dict[str, int]:
    db.update_sync_meta("MTR", "syncing", 0, 2)
    try:
        text = get_text(URLS["mtr_lines_csv"], timeout=25.0)
        reader = csv.DictReader(io.StringIO(text))

        stations: Dict[str, Tuple[str, str, str]] = {}
        line_dir_stops: Dict[Tuple[str, str], List[Tuple[int, str]]] = {}

        for row in reader:
            line = (row.get("Line Code") or "").strip()
            direction = (row.get("Direction") or "").strip()
            sta_code = (row.get("Station Code") or "").strip()
            sta_id = (row.get("Station ID") or "").strip()
            name_tc = (row.get("Chinese Name") or "").strip()
            name_en = (row.get("English Name") or "").strip()
            seq_raw = (row.get("Sequence") or "").strip()
            if not line or not direction or not sta_code:
                continue
            try:
                seq = int(round(float(seq_raw)))
            except ValueError:
                continue
            stations[sta_code] = (name_tc, name_en, sta_id)
            line_dir_stops.setdefault((line, direction), []).append((seq, sta_code))

        # Check which stations still need verified coordinates from rail_coords.json or LandsD Location Search
        file_coords = _load_cached_rail_coords()
        existing_coords: Dict[str, Tuple[float, float]] = {}
        missing_stations: List[Tuple[str, str, str]] = []
        for sta_code, (name_tc, name_en, _) in stations.items():
            ex = db.get_stop("MTR", sta_code)
            if ex and ex["lat"] is not None and ex["lng"] is not None:
                existing_coords[sta_code] = (ex["lat"], ex["lng"])
            elif sta_code in file_coords:
                existing_coords[sta_code] = file_coords[sta_code]
            else:
                missing_stations.append((sta_code, name_tc, name_en))

        if missing_stations:
            with ThreadPoolExecutor(max_workers=8) as pool:
                futs = {
                    pool.submit(resolve_station_coords, ntc, nen, "mtr"): code
                    for code, ntc, nen in missing_stations
                }
                for fut in as_completed(futs):
                    code = futs[fut]
                    try:
                        coords = fut.result()
                        if coords:
                            existing_coords[code] = coords
                    except Exception:
                        continue

        stop_rows = []
        for sta_code, (name_tc, name_en, sta_id) in stations.items():
            coords = existing_coords.get(sta_code)
            stop_rows.append(
                (
                    "MTR",
                    sta_code,
                    f"{name_tc}站" if not name_tc.endswith("站") else name_tc,
                    name_en,
                    coords[0] if coords else None,
                    coords[1] if coords else None,
                    json.dumps({"station_id": sta_id, "short_tc": name_tc}, ensure_ascii=False),
                )
            )
        db.upsert_stops(stop_rows)
        db.update_sync_meta("MTR", "syncing", 1, 2)

        route_rows = []
        rs_rows = []
        for (line, direction), seq_list in line_dir_stops.items():
            seq_list.sort(key=lambda x: x[0])
            rk = f"{line}:{direction}"
            first_code = seq_list[0][1]
            last_code = seq_list[-1][1]
            orig_tc, orig_en, _ = stations.get(first_code, ("", "", ""))
            dest_tc, dest_en, _ = stations.get(last_code, ("", "", ""))
            line_meta = MTR_LINES.get(line, {"tc": line, "en": line, "color": "#555555"})
            route_rows.append(
                (
                    "MTR",
                    rk,
                    line,
                    direction,
                    direction_to_api_key(direction),
                    orig_tc,
                    orig_en,
                    dest_tc,
                    dest_en,
                    json.dumps(
                        {
                            "line_name_tc": line_meta["tc"],
                            "line_name_en": line_meta["en"],
                            "color": line_meta["color"],
                            "api_dir": direction_to_api_key(direction),
                        },
                        ensure_ascii=False,
                    ),
                )
            )
            for idx, (_, sta_code) in enumerate(seq_list, start=1):
                rs_rows.append(("MTR", rk, idx, sta_code))

        db.upsert_routes(route_rows)
        db.replace_operator_route_stops("MTR", rs_rows)
        db.update_sync_meta("MTR", "ready", len(stop_rows), len(stop_rows))
        return {"stops": len(stop_rows), "routes": len(route_rows), "route_stops": len(rs_rows)}
    except Exception as exc:
        db.update_sync_meta("MTR", "error", 0, 2, str(exc))
        raise


def parse_schedule_payload(
    payload: Dict[str, Any],
    line_code: str,
    sta_code: str,
    direction_filter: Optional[str] = None,
    station_names: Optional[Dict[str, Tuple[str, str]]] = None,
    ref_now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    if not payload or payload.get("status") == 0:
        return []
    now = ref_now or now_hk()
    station_names = station_names or {}
    key = f"{line_code}-{sta_code}"
    entry = (payload.get("data") or {}).get(key) or {}
    line_meta = MTR_LINES.get(line_code, {"tc": line_code, "en": line_code, "color": "#555555"})

    target_api_dir = direction_to_api_key(direction_filter) if direction_filter else None
    out: List[Dict[str, Any]] = []
    for api_dir in ("UP", "DOWN"):
        if target_api_dir and api_dir != target_api_dir:
            continue
        csv_dir = direction_filter if direction_filter else ("UT" if api_dir == "UP" else "DT")
        rk = f"{line_code}:{csv_dir}"
        for train in entry.get(api_dir) or []:
            if str(train.get("valid", "Y")).upper() == "N":
                continue
            dest_code = str(train.get("dest") or "").strip()
            dest_tc, dest_en = station_names.get(dest_code, (dest_code, dest_code))
            eta_iso, parsed_min = parse_iso_eta(train.get("time"), ref_now=now)
            ttnt_raw = train.get("ttnt")
            eta_min: Optional[int] = parsed_min
            if ttnt_raw is not None and str(ttnt_raw).strip() != "":
                try:
                    eta_min = max(0, int(ttnt_raw))
                except ValueError:
                    pass
            if eta_iso is None and eta_min is not None:
                eta_iso = (now + timedelta(minutes=eta_min)).isoformat()
            out.append(
                make_eta(
                    operator="MTR",
                    route_code=line_code,
                    route_key=rk,
                    direction=csv_dir,
                    stop_id=sta_code,
                    dest_tc=dest_tc,
                    dest_en=dest_en,
                    eta_iso=eta_iso,
                    eta_min=eta_min,
                    platform=str(train.get("plat") or "") or None,
                    remark_tc=line_meta["tc"],
                    remark_en=line_meta["en"],
                    seq=int(train.get("seq") or 1),
                    color=line_meta["color"],
                )
            )
    return out


def _load_station_name_map(db: Optional[Database]) -> Dict[str, Tuple[str, str]]:
    if not db:
        return {}
    conn = db.connect()
    try:
        rows = conn.execute("SELECT stop_id, name_tc, name_en FROM stops WHERE operator = 'MTR'").fetchall()
        return {r["stop_id"]: (r["name_tc"], r["name_en"]) for r in rows}
    finally:
        conn.close()


def get_line_station_etas(
    line_code: str,
    sta_code: str,
    direction_filter: Optional[str] = None,
    db: Optional[Database] = None,
) -> List[Dict[str, Any]]:
    url = f"{URLS['mtr_eta']}?line={line_code}&sta={sta_code}&lang=TC"
    payload = get_json(url, timeout=12.0, retries=1)
    names = _load_station_name_map(db)
    return parse_schedule_payload(
        payload,
        line_code=line_code,
        sta_code=sta_code,
        direction_filter=direction_filter,
        station_names=names,
    )


def get_stop_etas(sta_code: str, db: Database) -> List[Dict[str, Any]]:
    routes = db.get_routes_at_stop("MTR", sta_code)
    unique_lines = list(dict.fromkeys(r["route_code"] for r in routes))
    if not unique_lines:
        return []
    names = _load_station_name_map(db)
    out: List[Dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=min(5, len(unique_lines))) as pool:
        futs = {
            pool.submit(
                get_json,
                f"{URLS['mtr_eta']}?line={line}&sta={sta_code}&lang=TC",
                12.0,
                1,
            ): line
            for line in unique_lines
        }
        for fut in as_completed(futs):
            line = futs[fut]
            try:
                payload = fut.result()
                out.extend(parse_schedule_payload(payload, line, sta_code, None, names))
            except Exception:
                continue
    return out
