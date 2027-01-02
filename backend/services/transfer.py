"""Multi-leg transfer stop auto-discovery and live cascading wait-time calculation."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta
import math
from typing import Any, Dict, List, Optional, Tuple

from ..db import Database
from ..geo import estimate_segmented_ride_minutes, estimate_walk_minutes, haversine_m
from ..providers.base import HK_TZ, now_hk, parse_iso_eta
from ..providers.gtfs_timetable import lookup_schedule_headway
from .eta_service import EtaService
from .sync_manager import SyncManager


def _stops_between(stops: List[Dict[str, Any]], start_seq: int, end_seq: int) -> List[Dict[str, Any]]:
    return [s for s in stops if start_seq <= s["seq"] <= end_seq and s["lat"] is not None and s["lng"] is not None]


def find_transfer_candidates(
    db: Database,
    sync_manager: SyncManager,
    legs: List[Dict[str, Any]],
    max_walk_m: float = 350.0,
) -> Dict[str, Any]:
    """Auto-discover overlapping / nearby transfer stops between consecutive legs (2 to N legs)."""
    if len(legs) < 2:
        raise ValueError("At least 2 legs are required to find transfer points")

    hydrated_legs: List[Dict[str, Any]] = []
    for leg in legs:
        op = str(leg["operator"]).upper()
        rk = str(leg["route_key"])
        res = sync_manager.ensure_route_stops(op, rk)
        route = res["route"]
        stops = res["stops"]
        if not route:
            raise ValueError(f"Route not found: {op} {rk}")
        hydrated_legs.append(
            {
                "operator": op,
                "route_key": res["route_key"],
                "route": route,
                "stops": stops,
                "board_stop_id": leg.get("board_stop_id"),
            }
        )

    segments: List[Dict[str, Any]] = []
    inferred_board_stop_id: Optional[str] = None
    for idx in range(len(hydrated_legs) - 1):
        leg_a = hydrated_legs[idx]
        leg_b = hydrated_legs[idx + 1]
        stops_a = [s for s in leg_a["stops"] if s["lat"] is not None and s["lng"] is not None]
        stops_b = [s for s in leg_b["stops"] if s["lat"] is not None and s["lng"] is not None]

        effective_board_id = leg_a["board_stop_id"] or inferred_board_stop_id
        board_seq_a: Optional[int] = None
        if effective_board_id:
            for s in stops_a:
                if s["stop_id"] == str(effective_board_id):
                    board_seq_a = s["seq"]
                    break

        if board_seq_a is not None:
            eligible_a = [s for s in stops_a if s["seq"] > board_seq_a]
        elif len(stops_a) > 1:
            eligible_a = stops_a[1:]
        else:
            eligible_a = stops_a

        eligible_b = stops_b[:-1] if len(stops_b) > 1 else stops_b

        pairs, used_radius, relaxed = _match_stop_pairs(
            eligible_a,
            eligible_b,
            max_walk_m=max_walk_m,
            all_stops_a=stops_a,
            board_seq_a=board_seq_a,
            op_a=leg_a["operator"],
        )

        inferred_board_stop_id = pairs[0]["board_stop"]["stop_id"] if pairs else None

        segments.append(
            {
                "from_leg_index": idx,
                "to_leg_index": idx + 1,
                "from_route": leg_a["route"],
                "to_route": leg_b["route"],
                "search_radius_m": used_radius,
                "relaxed_radius": relaxed,
                "candidates": pairs,
            }
        )

    return {
        "legs": [
            {
                "operator": h["operator"],
                "route_key": h["route_key"],
                "route": h["route"],
                "stops": h["stops"],
            }
            for h in hydrated_legs
        ],
        "segments": segments,
    }


def _match_stop_pairs(
    eligible_a: List[Dict[str, Any]],
    eligible_b: List[Dict[str, Any]],
    max_walk_m: float,
    all_stops_a: List[Dict[str, Any]],
    board_seq_a: Optional[int],
    op_a: str,
) -> Tuple[List[Dict[str, Any]], float, bool]:
    used_radius = max_walk_m
    relaxed = False

    def _scan(radius: float) -> List[Dict[str, Any]]:
        found = []
        for sa in eligible_a:
            for sb in eligible_b:
                if abs(sa["lat"] - sb["lat"]) > 0.009 or abs(sa["lng"] - sb["lng"]) > 0.01:
                    continue
                dist = haversine_m(sa["lat"], sa["lng"], sb["lat"], sb["lng"])
                if dist <= radius:
                    start_seq = board_seq_a if board_seq_a is not None else (all_stops_a[0]["seq"] if all_stops_a else 1)
                    seg_stops = _stops_between(all_stops_a, start_seq, sa["seq"])
                    est_ride = estimate_segmented_ride_minutes(seg_stops, op_a)
                    found.append(
                        {
                            "alight_stop": sa,
                            "board_stop": sb,
                            "walk_distance_m": int(round(dist)),
                            "estimated_walk_min": estimate_walk_minutes(dist),
                            "estimated_ride_min": est_ride,
                            "exact_overlap": dist <= 30.0 or (sa["name_tc"] == sb["name_tc"] and dist <= 120.0),
                        }
                    )
        return found

    raw_pairs = _scan(max_walk_m)
    if not raw_pairs and max_walk_m < 650.0:
        used_radius = 650.0
        relaxed = True
        raw_pairs = _scan(used_radius)

    raw_pairs.sort(key=lambda p: (not p["exact_overlap"], p["walk_distance_m"], p["alight_stop"]["seq"]))
    deduped: List[Dict[str, Any]] = []
    seen_alight = set()
    seen_names = set()
    for p in raw_pairs:
        a_id = p["alight_stop"]["stop_id"]
        name_pair = (p["alight_stop"]["name_tc"], p["board_stop"]["name_tc"])
        if a_id in seen_alight or name_pair in seen_names:
            continue
        seen_alight.add(a_id)
        seen_names.add(name_pair)
        deduped.append(p)
        if len(deduped) >= 12:
            break

    return deduped, used_radius, relaxed


def evaluate_transfer(
    db: Database,
    eta_service: EtaService,
    legs: List[Dict[str, Any]],
    transfers: List[Dict[str, Any]],
    mode: str = "before_boarding",
    bypass_cache: bool = False,
    ref_now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Evaluate real-time single-leg or multi-leg transfer waiting times for 1 to N legs."""
    if len(legs) < 1:
        raise ValueError("At least 1 leg is required")
    if len(transfers) != len(legs) - 1:
        raise ValueError("transfers length must equal len(legs) - 1")
    if mode not in ("before_boarding", "on_board"):
        raise ValueError("mode must be 'before_boarding' or 'on_board'")

    now = ref_now or now_hk()

    leg_etas: List[List[Dict[str, Any]]] = [[] for _ in legs]
    leg_timetables: List[Optional[Dict[str, Any]]] = [None for _ in legs]

    effective_legs: List[Dict[str, Any]] = []
    for idx, leg in enumerate(legs):
        leg_copy = dict(leg)
        op = str(leg_copy["operator"]).upper()
        rk = str(leg_copy["route_key"])
        route = db.get_route(op, rk)
        if route:
            gtfs_rid = str(route["extra"].get("route_id") or "") or None
            leg_timetables[idx] = db.get_route_timetable(op, route["route_code"], route["direction"], gtfs_route_id=gtfs_rid)
        if op == "MTR" and not leg_copy.get("manual_ride") and leg_copy.get("board_stop_id") and leg_copy.get("alight_stop_id"):
            r_stops = db.get_route_stops("MTR", rk)
            b_obj = next((s for s in r_stops if s["stop_id"] == str(leg_copy["board_stop_id"])), None)
            a_obj = next(
                (s for s in r_stops if s["stop_id"] == str(leg_copy["alight_stop_id"]) and (not b_obj or s["seq"] > b_obj["seq"])),
                None,
            )
            if b_obj and a_obj:
                seg_stops = _stops_between(r_stops, b_obj["seq"], a_obj["seq"])
                if len(seg_stops) >= 2:
                    leg_copy["ride_min"] = estimate_segmented_ride_minutes(seg_stops, "MTR")
        effective_legs.append(leg_copy)

    with ThreadPoolExecutor(max_workers=len(legs)) as pool:
        futs = {}
        for idx, leg in enumerate(legs):
            op = str(leg["operator"]).upper()
            rk = str(leg["route_key"])
            is_onboard_first = idx == 0 and mode == "on_board"
            query_stop = str(leg["alight_stop_id"]) if is_onboard_first else str(leg["board_stop_id"])
            raw_seq = leg.get("alight_stop_seq") if is_onboard_first else leg.get("board_stop_seq")
            query_seq = int(raw_seq) if raw_seq is not None else None
            futs[
                pool.submit(
                    eta_service.get_route_stop_etas,
                    op,
                    rk,
                    query_stop,
                    bypass_cache,
                    True,
                    query_seq,
                )
            ] = idx

        for fut in as_completed(futs):
            idx = futs[fut]
            try:
                leg_etas[idx] = fut.result()
            except Exception:
                leg_etas[idx] = []

    return compute_cascading_journeys(
        legs=effective_legs,
        transfers=transfers,
        leg_etas=leg_etas,
        mode=mode,
        ref_now=now,
        leg_timetables=leg_timetables,
    )


def _average_live_headway_min(candidates: List[Tuple[datetime, Dict[str, Any]]]) -> Optional[int]:
    if len(candidates) < 2:
        return None
    gaps = []
    for i in range(len(candidates) - 1):
        diff = (candidates[i + 1][0] - candidates[i][0]).total_seconds() / 60.0
        if 2.0 <= diff <= 120.0:
            gaps.append(diff)
    if not gaps:
        return None
    return max(2, int(round(sum(gaps) / len(gaps))))


def compute_cascading_journeys(
    legs: List[Dict[str, Any]],
    transfers: List[Dict[str, Any]],
    leg_etas: List[List[Dict[str, Any]]],
    mode: str = "before_boarding",
    ref_now: Optional[datetime] = None,
    leg_timetables: Optional[List[Optional[Dict[str, Any]]]] = None,
) -> Dict[str, Any]:
    """Pure calculation kernel for cascading multi-leg transfer waiting times with headway projection."""
    now = ref_now or now_hk()
    timetables = leg_timetables or [None for _ in legs]

    def _valid_times(etas: List[Dict[str, Any]]) -> List[Tuple[datetime, Dict[str, Any]]]:
        parsed = []
        for e in etas:
            dt = _eta_to_dt(e, now)
            if dt is not None and (dt - now).total_seconds() >= -30.0:
                parsed.append((dt, e))
        parsed.sort(key=lambda x: x[0])
        return parsed

    parsed_by_leg = [_valid_times(etas) for etas in leg_etas]
    leg0_options = parsed_by_leg[0][:3]
    leg0_estimated_flags = [False for _ in leg0_options]

    if mode == "on_board":
        est_rem_raw = legs[0].get("onboard_est_remaining_min")
        est_rem = int(est_rem_raw) if est_rem_raw is not None and int(est_rem_raw) > 0 else None
        if est_rem is not None:
            min_plausible = max(2.0, est_rem * 0.55) if est_rem >= 5 else 0.0
            filtered = [
                (dt, e)
                for dt, e in parsed_by_leg[0]
                if (dt - now).total_seconds() / 60.0 >= min_plausible
            ]
            if filtered:
                leg0_options = filtered[:3]
                leg0_estimated_flags = [False for _ in leg0_options]
            else:
                est_dt = now + timedelta(minutes=est_rem)
                leg0_options = [(est_dt, {"platform": None, "remark_tc": "", "remark_en": ""})]
                leg0_estimated_flags = [True]

    journeys: List[Dict[str, Any]] = []
    is_direct = len(legs) == 1
    for opt_idx, (dt0, eta0) in enumerate(leg0_options):
        leg0_is_est = leg0_estimated_flags[opt_idx]
        ride0 = int(legs[0].get("ride_min") or 0)
        has_leg0_alight = (not is_direct) or (bool(legs[0].get("alight_stop_id")) and ride0 > 0)
        if mode == "on_board":
            board_dt_0 = None
            alight_dt_prev: Optional[datetime] = dt0
            first_wait_min = max(0, int(round((dt0 - now).total_seconds() / 60.0)))
        else:
            board_dt_0 = dt0
            alight_dt_prev = (dt0 + timedelta(minutes=ride0)) if has_leg0_alight else None
            first_wait_min = max(0, int(round((dt0 - now).total_seconds() / 60.0)))

        timeline_legs: List[Dict[str, Any]] = [
            {
                "leg_index": 0,
                "operator": legs[0]["operator"],
                "route_key": legs[0]["route_key"],
                "board_eta_iso": board_dt_0.isoformat() if board_dt_0 else None,
                "board_in_min": first_wait_min if mode == "before_boarding" else None,
                "alight_eta_iso": alight_dt_prev.isoformat() if alight_dt_prev else None,
                "alight_in_min": (
                    max(0, int(round((alight_dt_prev - now).total_seconds() / 60.0)))
                    if alight_dt_prev
                    else None
                ),
                "ride_min": ride0 if (mode == "before_boarding" and has_leg0_alight) else None,
                "platform": eta0.get("platform"),
                "remark_tc": eta0.get("remark_tc", ""),
                "remark_en": eta0.get("remark_en", ""),
                "eta_operator": eta0.get("eta_operator") or legs[0]["operator"],
                "joint_operated": bool(eta0.get("joint_operated")),
                "estimated": leg0_is_est,
            }
        ]

        transfer_results: List[Dict[str, Any]] = []
        total_wait_min = 0
        all_connected = True
        has_estimated = leg0_is_est

        for k in range(1, len(legs)):
            walk_min = max(0, int(transfers[k - 1].get("walk_min") or 0))
            walk_dist_m = transfers[k - 1].get("walk_distance_m")
            ready_dt = alight_dt_prev + timedelta(minutes=walk_min)
            next_candidates = parsed_by_leg[k]

            catchable = [(dt, e) for dt, e in next_candidates if dt >= ready_dt]
            missed = [(dt, e) for dt, e in next_candidates if dt < ready_dt]
            missed_by_min = None
            if missed:
                last_missed_dt = missed[-1][0]
                diff_m = int(round((ready_dt - last_missed_dt).total_seconds() / 60.0))
                if 0 <= diff_m <= 10:
                    missed_by_min = max(1, diff_m) if diff_m == 0 else diff_m

            if catchable:
                caught_dt, caught_eta = catchable[0]
                wait_min = max(0, int(round((caught_dt - ready_dt).total_seconds() / 60.0)))
                total_wait_min += wait_min
                status = "tight" if wait_min <= 1 else ("smooth" if wait_min <= 6 else "wait")
                backup_wait_min = (
                    max(0, int(round((catchable[1][0] - ready_dt).total_seconds() / 60.0)))
                    if len(catchable) >= 2
                    else None
                )
                backup_eta_iso = catchable[1][0].isoformat() if len(catchable) >= 2 else None
                transfer_results.append(
                    {
                        "from_leg_index": k - 1,
                        "to_leg_index": k,
                        "walk_min": walk_min,
                        "walk_distance_m": walk_dist_m,
                        "ready_iso": ready_dt.isoformat(),
                        "caught_eta_iso": caught_dt.isoformat(),
                        "wait_min": wait_min,
                        "backup_wait_min": backup_wait_min,
                        "backup_eta_iso": backup_eta_iso,
                        "missed_by_min": missed_by_min,
                        "status": status,
                        "caught_operator": caught_eta.get("eta_operator") or legs[k]["operator"],
                        "joint_operated": bool(caught_eta.get("joint_operated")),
                        "estimated": False,
                        "estimate_source": None,
                        "headway_min": None,
                        "last_official_eta_iso": None,
                        "last_bus": None,
                    }
                )
                ride_k = int(legs[k].get("ride_min") or 0)
                has_final_alight = bool(legs[k].get("alight_stop_id")) and ride_k > 0
                should_calc_alight = k < len(legs) - 1 or has_final_alight
                alight_dt_next = caught_dt + timedelta(minutes=ride_k) if should_calc_alight else None
                timeline_legs.append(
                    {
                        "leg_index": k,
                        "operator": legs[k]["operator"],
                        "route_key": legs[k]["route_key"],
                        "board_eta_iso": caught_dt.isoformat(),
                        "board_in_min": max(0, int(round((caught_dt - now).total_seconds() / 60.0))),
                        "alight_eta_iso": alight_dt_next.isoformat() if alight_dt_next else None,
                        "alight_in_min": (
                            max(0, int(round((alight_dt_next - now).total_seconds() / 60.0)))
                            if alight_dt_next
                            else None
                        ),
                        "ride_min": ride_k if should_calc_alight else None,
                        "platform": caught_eta.get("platform"),
                        "remark_tc": caught_eta.get("remark_tc", ""),
                        "remark_en": caught_eta.get("remark_en", ""),
                        "eta_operator": caught_eta.get("eta_operator") or legs[k]["operator"],
                        "joint_operated": bool(caught_eta.get("joint_operated")),
                        "estimated": False,
                    }
                )
                alight_dt_prev = alight_dt_next or caught_dt
                continue

            # Beyond live official ETA window -> check official last-bus, live headway, then official timetable headway
            last_live_dt = next_candidates[-1][0] if next_candidates else None
            last_live_iso = last_live_dt.isoformat() if last_live_dt else None
            sched_info = lookup_schedule_headway(timetables[k] if k < len(timetables) else None, ready_dt)

            if sched_info.get("before_first_bus") or sched_info.get("after_last_bus"):
                all_connected = False
                is_before_first = bool(sched_info.get("before_first_bus"))
                transfer_results.append(
                    {
                        "from_leg_index": k - 1,
                        "to_leg_index": k,
                        "walk_min": walk_min,
                        "walk_distance_m": walk_dist_m,
                        "ready_iso": ready_dt.isoformat(),
                        "caught_eta_iso": None,
                        "wait_min": None,
                        "backup_wait_min": None,
                        "backup_eta_iso": None,
                        "missed_by_min": missed_by_min,
                        "status": "before_first_bus" if is_before_first else "after_last_bus",
                        "estimated": False,
                        "estimate_source": "official_timetable",
                        "headway_min": None,
                        "last_official_eta_iso": last_live_iso,
                        "first_bus": sched_info.get("first_bus"),
                        "last_bus": sched_info.get("last_bus"),
                    }
                )
                timeline_legs.append(_empty_timeline_leg(k, legs[k]))
                break

            live_hw = _average_live_headway_min(next_candidates)
            sched_hw = sched_info.get("headway_min")

            projected_dt: Optional[datetime] = None
            used_hw: Optional[int] = None
            est_source: Optional[str] = None

            if live_hw is not None and last_live_dt is not None:
                steps = max(1, math.ceil((ready_dt - last_live_dt).total_seconds() / (live_hw * 60.0)))
                projected_dt = last_live_dt + timedelta(minutes=steps * live_hw)
                used_hw = live_hw
                est_source = "live_headway"
            elif sched_hw is not None:
                used_hw = sched_hw
                est_source = "official_timetable"
                if last_live_dt is not None:
                    steps = max(1, math.ceil((ready_dt - last_live_dt).total_seconds() / (sched_hw * 60.0)))
                    projected_dt = last_live_dt + timedelta(minutes=steps * sched_hw)
                else:
                    projected_dt = ready_dt + timedelta(minutes=max(1, int(round(sched_hw / 2.0))))

            if projected_dt is not None and used_hw is not None:
                has_estimated = True
                wait_min = max(0, int(round((projected_dt - ready_dt).total_seconds() / 60.0)))
                total_wait_min += wait_min
                transfer_results.append(
                    {
                        "from_leg_index": k - 1,
                        "to_leg_index": k,
                        "walk_min": walk_min,
                        "walk_distance_m": walk_dist_m,
                        "ready_iso": ready_dt.isoformat(),
                        "caught_eta_iso": projected_dt.isoformat(),
                        "wait_min": wait_min,
                        "backup_wait_min": wait_min + used_hw,
                        "backup_eta_iso": (projected_dt + timedelta(minutes=used_hw)).isoformat(),
                        "missed_by_min": missed_by_min,
                        "status": "estimated",
                        "estimated": True,
                        "estimate_source": est_source,
                        "headway_min": used_hw,
                        "last_official_eta_iso": last_live_iso,
                        "last_bus": sched_info.get("last_bus"),
                    }
                )
                ride_k = int(legs[k].get("ride_min") or 0)
                has_final_alight = bool(legs[k].get("alight_stop_id")) and ride_k > 0
                should_calc_alight = k < len(legs) - 1 or has_final_alight
                alight_dt_next = projected_dt + timedelta(minutes=ride_k) if should_calc_alight else None
                timeline_legs.append(
                    {
                        "leg_index": k,
                        "operator": legs[k]["operator"],
                        "route_key": legs[k]["route_key"],
                        "board_eta_iso": projected_dt.isoformat(),
                        "board_in_min": max(0, int(round((projected_dt - now).total_seconds() / 60.0))),
                        "alight_eta_iso": alight_dt_next.isoformat() if alight_dt_next else None,
                        "alight_in_min": (
                            max(0, int(round((alight_dt_next - now).total_seconds() / 60.0)))
                            if alight_dt_next
                            else None
                        ),
                        "ride_min": ride_k if should_calc_alight else None,
                        "platform": None,
                        "remark_tc": "",
                        "remark_en": "",
                        "estimated": True,
                    }
                )
                alight_dt_prev = alight_dt_next or projected_dt
            else:
                all_connected = False
                transfer_results.append(
                    {
                        "from_leg_index": k - 1,
                        "to_leg_index": k,
                        "walk_min": walk_min,
                        "walk_distance_m": walk_dist_m,
                        "ready_iso": ready_dt.isoformat(),
                        "caught_eta_iso": None,
                        "wait_min": None,
                        "backup_wait_min": None,
                        "backup_eta_iso": None,
                        "missed_by_min": missed_by_min,
                        "status": "no_eta",
                        "estimated": False,
                        "estimate_source": None,
                        "headway_min": None,
                        "last_official_eta_iso": last_live_iso,
                        "last_bus": sched_info.get("last_bus"),
                    }
                )
                timeline_legs.append(_empty_timeline_leg(k, legs[k]))
                break

        final_alight_iso = None
        total_journey_min = None
        if all_connected and len(timeline_legs) == len(legs):
            last_leg_info = timeline_legs[-1]
            if last_leg_info.get("alight_eta_iso"):
                final_alight_iso = last_leg_info["alight_eta_iso"]
                final_dt = datetime.fromisoformat(final_alight_iso)
                ref_start = board_dt_0 if (mode == "before_boarding" and board_dt_0 is not None) else now
                diff_min = int(round((final_dt - ref_start).total_seconds() / 60.0))
                total_journey_min = max(0, diff_min) if (is_direct and mode == "on_board") else max(1, diff_min)

        journeys.append(
            {
                "option_index": opt_idx,
                "is_direct": is_direct,
                "all_connected": all_connected,
                "has_estimated": has_estimated,
                "total_transfer_wait_min": None if is_direct else (total_wait_min if all_connected else None),
                "final_alight_eta_iso": final_alight_iso,
                "total_journey_min": total_journey_min,
                "legs": timeline_legs,
                "transfers": transfer_results,
            }
        )

    return {
        "generated_at": now.isoformat(),
        "mode": mode,
        "leg_etas": leg_etas,
        "journeys": journeys,
    }


def _empty_timeline_leg(idx: int, leg: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "leg_index": idx,
        "operator": leg["operator"],
        "route_key": leg["route_key"],
        "board_eta_iso": None,
        "board_in_min": None,
        "alight_eta_iso": None,
        "alight_in_min": None,
        "ride_min": None,
        "platform": None,
        "remark_tc": "",
        "remark_en": "",
        "estimated": False,
    }


def _eta_to_dt(eta: Dict[str, Any], ref_now: datetime) -> Optional[datetime]:
    iso = eta.get("eta_iso")
    if iso:
        parsed_iso, _ = parse_iso_eta(iso, ref_now=ref_now)
        if parsed_iso:
            return datetime.fromisoformat(parsed_iso).astimezone(HK_TZ)
    eta_min = eta.get("eta_min")
    if eta_min is not None:
        return ref_now + timedelta(minutes=int(eta_min))
    return None
