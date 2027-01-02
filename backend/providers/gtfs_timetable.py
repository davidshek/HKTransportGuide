"""Official Hong Kong Transport Department GTFS timetable, headway, and fare parser.

Source: https://static.data.gov.hk/td/pt-headway-en/gtfs.zip
Covers KMB, LWB, CTB, joint KMB+CTB / LWB+CTB, MTR Bus (LRTFeeder), and GMB.
"""

import csv
from datetime import datetime
import io
import json
import zipfile
from typing import Any, Dict, List, Optional, Tuple

from ..config import URLS
from ..db import Database
from ..http_client import request_bytes

AGENCY_TO_OPS: Dict[str, List[str]] = {
    "KMB": ["KMB"],
    "LWB": ["KMB"],
    "CTB": ["CTB"],
    "KMB+CTB": ["KMB", "CTB"],
    "LWB+CTB": ["KMB", "CTB"],
    "LRTFeeder": ["MTR_BUS"],
    "GMB": ["GMB"],
}


def _hhmm_to_min(t: str) -> Optional[int]:
    """Convert 'HH:MM:SS', 'HH:MM', or 'HHMM' into minutes since 00:00 (supports >= 24:00)."""
    s = (t or "").strip()
    if not s:
        return None
    if ":" in s:
        parts = s.split(":")
        try:
            return int(parts[0]) * 60 + int(parts[1])
        except ValueError:
            return None
    if len(s) == 4 and s.isdigit():
        return int(s[:2]) * 60 + int(s[2:])
    return None


def _min_to_hhmm(m: int) -> str:
    h, mm = divmod(max(0, int(m)), 60)
    return f"{h:02d}:{mm:02d}"


def _classify_calendar_row(row: Dict[str, str]) -> List[str]:
    """Map GTFS calendar.txt row to canonical day buckets: weekday, saturday, holiday."""
    buckets: List[str] = []
    mon_fri = any(row.get(d) == "1" for d in ("monday", "tuesday", "wednesday", "thursday", "friday"))
    if mon_fri:
        buckets.append("weekday")
    if row.get("saturday") == "1":
        buckets.append("saturday")
    if row.get("sunday") == "1":
        buckets.append("holiday")
    return buckets or ["weekday"]


def parse_gtfs_bytes(raw_zip: bytes) -> List[Tuple[str, str, str, str, Optional[float], str]]:
    """Parse GTFS zip bytes into DB rows: (operator, route_code, direction, gtfs_route_id, full_fare, schedule_json)."""
    zf = zipfile.ZipFile(io.BytesIO(raw_zip))

    def _read_csv(filename: str) -> List[Dict[str, str]]:
        if filename not in zf.namelist():
            return []
        text = zf.read(filename).decode("utf-8-sig")
        return list(csv.DictReader(io.StringIO(text)))

    # 1. Calendar service_id -> day buckets
    service_buckets: Dict[str, List[str]] = {}
    for c in _read_csv("calendar.txt"):
        sid = (c.get("service_id") or "").strip()
        if sid:
            service_buckets[sid] = _classify_calendar_row(c)

    # 2. Routes filtered to supported operators
    gtfs_routes: Dict[str, Dict[str, Any]] = {}
    for r in _read_csv("routes.txt"):
        ag = (r.get("agency_id") or "").strip()
        ops = AGENCY_TO_OPS.get(ag)
        if not ops:
            continue
        rid = (r.get("route_id") or "").strip()
        code = (r.get("route_short_name") or "").strip()
        if not rid or not code:
            continue
        gtfs_routes[rid] = {
            "route_id": rid,
            "ops": ops,
            "route_code": code,
            "long_name": (r.get("route_long_name") or "").strip(),
        }

    # 3. Full fares from fare_attributes.txt + fare_rules.txt
    fare_price: Dict[str, float] = {}
    for fa in _read_csv("fare_attributes.txt"):
        fid = (fa.get("fare_id") or "").strip()
        try:
            price = float(fa.get("price") or "")
        except ValueError:
            continue
        if fid:
            fare_price[fid] = price

    # Map (gtfs_route_id, bound_num) -> max full fare
    max_fare: Dict[Tuple[str, str], float] = {}
    for fr in _read_csv("fare_rules.txt"):
        rid = (fr.get("route_id") or "").strip()
        fid = (fr.get("fare_id") or "").strip()
        if rid not in gtfs_routes or fid not in fare_price:
            continue
        parts = fid.split("-")
        bound = parts[1] if len(parts) >= 2 else "1"
        key = (rid, bound)
        price = fare_price[fid]
        if key not in max_fare or price > max_fare[key]:
            max_fare[key] = price

    # 4. Frequencies keyed by trip_id
    freq_by_trip: Dict[str, List[Tuple[int, int, int]]] = {}
    for f in _read_csv("frequencies.txt"):
        tid = (f.get("trip_id") or "").strip()
        st = _hhmm_to_min(f.get("start_time") or "")
        et = _hhmm_to_min(f.get("end_time") or "")
        try:
            hw_min = max(1, int(round(int(f.get("headway_secs") or "0") / 60.0)))
        except ValueError:
            continue
        if tid and st is not None and et is not None:
            freq_by_trip.setdefault(tid, []).append((st, et, hw_min))

    # 5. Group trips & frequency windows by (gtfs_route_id, bound_num) -> day_bucket
    # Each entry collects frequency windows and fixed departure minutes
    sched_acc: Dict[Tuple[str, str], Dict[str, Dict[str, Any]]] = {}
    for t in _read_csv("trips.txt"):
        rid = (t.get("route_id") or "").strip()
        if rid not in gtfs_routes:
            continue
        tid = (t.get("trip_id") or "").strip()
        sid = (t.get("service_id") or "").strip()
        parts = tid.split("-")
        bound = parts[1] if len(parts) >= 2 else "1"
        dep_hhmm = parts[3] if len(parts) >= 4 else ""
        dep_min = _hhmm_to_min(dep_hhmm)
        buckets = service_buckets.get(sid, ["weekday"])

        rk_key = (rid, bound)
        day_map = sched_acc.setdefault(rk_key, {})
        trip_freqs = freq_by_trip.get(tid)

        for b in buckets:
            b_acc = day_map.setdefault(b, {"windows": [], "fixed": set()})
            if trip_freqs:
                b_acc["windows"].extend(trip_freqs)
            elif dep_min is not None:
                b_acc["fixed"].add(dep_min)

    # 6. Consolidate and merge per (operator, route_code, direction)
    # Keep normal main routes prioritized over short-working variants if multiple GTFS route_ids share (op, code, dir)
    best_by_op_route_dir: Dict[Tuple[str, str, str], Tuple[int, str, Optional[float], Dict[str, Any]]] = {}
    rows_out: List[Tuple[str, str, str, str, Optional[float], str]] = []

    for (rid, bound), day_map in sched_acc.items():
        rmeta = gtfs_routes[rid]
        compiled_days: Dict[str, Any] = {}
        total_span_score = 0

        for day_key in ("weekday", "saturday", "holiday"):
            b_acc = day_map.get(day_key)
            if not b_acc:
                continue
            day_summary = _compile_day_schedule(b_acc["windows"], sorted(b_acc["fixed"]))
            if day_summary:
                compiled_days[day_key] = day_summary
                total_span_score += len(day_summary.get("periods", [])) * 10 + len(day_summary.get("departures", []))

        if not compiled_days:
            continue

        # Penalize special / short-working variants so normal service wins for (op, code, dir)
        long_up = rmeta["long_name"].upper()
        if "SPECIAL" in long_up or "SHORT WORKING" in long_up or "OMIT" in long_up:
            total_span_score = max(1, total_span_score // 4)

        fare = max_fare.get((rid, bound))
        if fare is None:
            fare = max_fare.get((rid, "1"))

        for op in rmeta["ops"]:
            if op == "GMB":
                direction = bound  # '1' or '2' matching GMB route_seq
                # GMB routes have exact gtfs_route_id matching data.etagmb.gov.hk route_id
                rows_out.append(
                    (
                        op,
                        rmeta["route_code"],
                        direction,
                        rid,
                        fare,
                        json.dumps(compiled_days, ensure_ascii=False, separators=(",", ":")),
                    )
                )
            else:
                direction = "O" if bound == "1" else "I"
                key = (op, rmeta["route_code"], direction)
                prev = best_by_op_route_dir.get(key)
                if prev is None or total_span_score > prev[0]:
                    best_by_op_route_dir[key] = (total_span_score, rid, fare, compiled_days)

    for (op, code, direction), (_, rid, fare, compiled_days) in best_by_op_route_dir.items():
        rows_out.append(
            (
                op,
                code,
                direction,
                rid,
                fare,
                json.dumps(compiled_days, ensure_ascii=False, separators=(",", ":")),
            )
        )

    return rows_out


def _compile_day_schedule(
    windows: List[Tuple[int, int, int]],
    fixed_mins: List[int],
) -> Optional[Dict[str, Any]]:
    if not windows and not fixed_mins:
        return None

    all_starts: List[int] = []
    all_ends: List[int] = []

    # Sort & merge contiguous frequency windows with identical or very close headways
    windows_sorted = sorted(set(windows), key=lambda x: (x[0], x[1], x[2]))
    merged_periods: List[Dict[str, Any]] = []
    for st, et, hw in windows_sorted:
        all_starts.append(st)
        all_ends.append(et)
        if merged_periods and merged_periods[-1]["_end"] >= st and abs(merged_periods[-1]["min_hw"] - hw) <= 2 and abs(merged_periods[-1]["max_hw"] - hw) <= 3:
            merged_periods[-1]["_end"] = max(merged_periods[-1]["_end"], et)
            merged_periods[-1]["min_hw"] = min(merged_periods[-1]["min_hw"], hw)
            merged_periods[-1]["max_hw"] = max(merged_periods[-1]["max_hw"], hw)
        else:
            merged_periods.append({"_start": st, "_end": et, "min_hw": hw, "max_hw": hw})

    for fm in fixed_mins:
        all_starts.append(fm)
        all_ends.append(fm)

    periods_out = [
        {
            "start": _min_to_hhmm(p["_start"]),
            "end": _min_to_hhmm(p["_end"]),
            "min_hw": p["min_hw"],
            "max_hw": p["max_hw"],
        }
        for p in merged_periods[:24]
    ]

    # Only include explicit departure times if route has fixed departures outside frequency windows
    departures_out = [_min_to_hhmm(m) for m in fixed_mins[:20]] if (not periods_out or len(fixed_mins) <= 12) else []

    return {
        "first": _min_to_hhmm(min(all_starts)),
        "last": _min_to_hhmm(max(all_ends)),
        "periods": periods_out,
        "departures": departures_out,
    }


def sync_timetables(db: Database) -> int:
    """Download official Transport Department gtfs.zip and store timetables in SQLite."""
    raw = request_bytes(URLS["td_gtfs_zip"], timeout=45.0, retries=2)
    rows = parse_gtfs_bytes(raw)
    db.replace_route_timetables(rows)
    return len(rows)


def lookup_schedule_headway(timetable: Optional[Dict[str, Any]], dt_hk: datetime) -> Dict[str, Any]:
    """Return official headway (minutes) and before-first / after-last bus status for a given HK datetime."""
    if not timetable:
        return {"headway_min": None, "after_last_bus": False, "before_first_bus": False, "last_bus": None, "first_bus": None}

    sched = timetable.get("schedule") or {}
    wd = dt_hk.weekday()  # 0=Mon..5=Sat,6=Sun
    day_key = "holiday" if wd == 6 else ("saturday" if wd == 5 else "weekday")
    day = sched.get(day_key) or sched.get("weekday")
    if not day:
        return {"headway_min": None, "after_last_bus": False, "before_first_bus": False, "last_bus": None, "first_bus": None}

    cur_min = dt_hk.hour * 60 + dt_hk.minute
    first_m = _hhmm_to_min(day.get("first") or "")
    last_m = _hhmm_to_min(day.get("last") or "")

    # Distinguish post-midnight after-last-bus (00:00-04:59) from morning before-first-bus (>= 05:00)
    adj_cur = cur_min
    after_last = False
    before_first = False
    if first_m is not None and cur_min < first_m:
        if last_m is not None and last_m >= 1440 and (cur_min + 1440) <= last_m + 15:
            adj_cur = cur_min + 1440
        elif cur_min < first_m - 15:
            if cur_min < 300:
                after_last = True
            else:
                before_first = True
    elif last_m is not None and cur_min > (last_m + 15):
        after_last = True

    matched_hw: Optional[int] = None
    for p in day.get("periods") or []:
        st = _hhmm_to_min(p.get("start") or "")
        et = _hhmm_to_min(p.get("end") or "")
        if st is not None and et is not None and st <= adj_cur <= et:
            matched_hw = int(round((p["min_hw"] + p["max_hw"]) / 2.0))
            break

    # If between periods or slightly outside, infer from fixed departures or nearest period
    if matched_hw is None and not after_last and not before_first:
        deps = [_hhmm_to_min(x) for x in (day.get("departures") or [])]
        deps = [d for d in deps if d is not None]
        if len(deps) >= 2:
            gaps = [deps[i + 1] - deps[i] for i in range(len(deps) - 1) if 2 <= (deps[i + 1] - deps[i]) <= 120]
            if gaps:
                matched_hw = int(round(sum(gaps) / len(gaps)))
        elif day.get("periods"):
            last_p = day["periods"][-1]
            matched_hw = int(round((last_p["min_hw"] + last_p["max_hw"]) / 2.0))

    return {
        "headway_min": matched_hw,
        "after_last_bus": after_last,
        "before_first_bus": before_first,
        "first_bus": day.get("first"),
        "last_bus": day.get("last"),
        "day_type": day_key,
    }
