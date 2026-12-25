"""Multi-leg transfer stop auto-discovery and live cascading wait-time calculation."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple

from ..db import Database
from ..geo import estimate_ride_minutes, estimate_walk_minutes, haversine_m
from ..providers.base import HK_TZ, now_hk, parse_iso_eta
from .eta_service import EtaService
from .sync_manager import SyncManager


def _cumulative_route_distance_m(stops: List[Dict[str, Any]], start_seq: int, end_seq: int) -> Tuple[float, int]:
    """Compute cumulative distance along ordered stops between start_seq and end_seq."""
    segment = [s for s in stops if start_seq <= s["seq"] <= end_seq and s["lat"] is not None and s["lng"] is not None]
    if len(segment) < 2:
        return 0.0, max(1, end_seq - start_seq)
    total = 0.0
    for i in range(len(segment) - 1):
        total += haversine_m(segment[i]["lat"], segment[i]["lng"], segment[i + 1]["lat"], segment[i + 1]["lng"])
    return total, len(segment) - 1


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

        # Respect boarding stop sequence on Leg A (explicit or chained from previous segment's top match)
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
    raw_pairs: List[Dict[str, Any]] = []
    used_radius = max_walk_m
    relaxed = False

    def _scan(radius: float) -> List[Dict[str, Any]]:
        found = []
        for sa in eligible_a:
            for sb in eligible_b:
                # Quick lat/lng delta guard (~0.008 deg ~ 880m)
                if abs(sa["lat"] - sb["lat"]) > 0.009 or abs(sa["lng"] - sb["lng"]) > 0.01:
                    continue
                dist = haversine_m(sa["lat"], sa["lng"], sb["lat"], sb["lng"])
                if dist <= radius:
                    # Estimate ride time on Leg A from board_seq_a (or first stop) to sa.seq
                    start_seq = board_seq_a if board_seq_a is not None else (all_stops_a[0]["seq"] if all_stops_a else 1)
                    ride_dist_m, stop_hops = _cumulative_route_distance_m(all_stops_a, start_seq, sa["seq"])
                    est_ride = estimate_ride_minutes(ride_dist_m, stop_hops, op_a)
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

    # Sort by exact overlap / shortest walk distance, then deduplicate by alight_stop_id & name pair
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
    """Evaluate real-time multi-leg transfer waiting times for 2 to N legs."""
    if len(legs) < 2:
        raise ValueError("At least 2 legs are required")
    if len(transfers) != len(legs) - 1:
        raise ValueError("transfers length must equal len(legs) - 1")
    if mode not in ("before_boarding", "on_board"):
        raise ValueError("mode must be 'before_boarding' or 'on_board'")

    now = ref_now or now_hk()

    # Fetch live ETAs concurrently for all legs
    leg_etas: List[List[Dict[str, Any]]] = [[] for _ in legs]
    with ThreadPoolExecutor(max_workers=len(legs)) as pool:
        futs = {}
        for idx, leg in enumerate(legs):
            op = str(leg["operator"]).upper()
            rk = str(leg["route_key"])
            if idx == 0 and mode == "on_board":
                query_stop = str(leg["alight_stop_id"])
            else:
                query_stop = str(leg["board_stop_id"])
            futs[pool.submit(eta_service.get_route_stop_etas, op, rk, query_stop, bypass_cache)] = idx

        for fut in as_completed(futs):
            idx = futs[fut]
            try:
                leg_etas[idx] = fut.result()
            except Exception:
                leg_etas[idx] = []

    return compute_cascading_journeys(
        legs=legs,
        transfers=transfers,
        leg_etas=leg_etas,
        mode=mode,
        ref_now=now,
    )


def compute_cascading_journeys(
    legs: List[Dict[str, Any]],
    transfers: List[Dict[str, Any]],
    leg_etas: List[List[Dict[str, Any]]],
    mode: str = "before_boarding",
    ref_now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Pure calculation kernel for cascading multi-leg transfer waiting times (easy to unit test)."""
    now = ref_now or now_hk()

    def _valid_times(etas: List[Dict[str, Any]]) -> List[Tuple[datetime, Dict[str, Any]]]:
        parsed = []
        for e in etas:
            dt = _eta_to_dt(e, now)
            if dt is not None:
                parsed.append((dt, e))
        parsed.sort(key=lambda x: x[0])
        return parsed

    parsed_by_leg = [_valid_times(etas) for etas in leg_etas]
    leg0_options = parsed_by_leg[0][:3]

    journeys: List[Dict[str, Any]] = []
    for opt_idx, (dt0, eta0) in enumerate(leg0_options):
        ride0 = int(legs[0].get("ride_min") or 0)
        if mode == "on_board":
            board_dt_0 = None
            alight_dt_prev = dt0
            first_wait_min = max(0, int(round((dt0 - now).total_seconds() / 60.0)))
        else:
            board_dt_0 = dt0
            alight_dt_prev = dt0 + timedelta(minutes=ride0)
            first_wait_min = max(0, int(round((dt0 - now).total_seconds() / 60.0)))

        timeline_legs: List[Dict[str, Any]] = [
            {
                "leg_index": 0,
                "operator": legs[0]["operator"],
                "route_key": legs[0]["route_key"],
                "board_eta_iso": board_dt_0.isoformat() if board_dt_0 else None,
                "board_in_min": first_wait_min if mode == "before_boarding" else None,
                "alight_eta_iso": alight_dt_prev.isoformat(),
                "alight_in_min": max(0, int(round((alight_dt_prev - now).total_seconds() / 60.0))),
                "ride_min": ride0 if mode == "before_boarding" else None,
                "platform": eta0.get("platform"),
                "remark_tc": eta0.get("remark_tc", ""),
                "remark_en": eta0.get("remark_en", ""),
            }
        ]

        transfer_results: List[Dict[str, Any]] = []
        total_wait_min = 0
        all_connected = True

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
                if wait_min <= 1:
                    status = "tight"
                elif wait_min <= 6:
                    status = "smooth"
                else:
                    status = "wait"

                backup_wait_min = None
                if len(catchable) >= 2:
                    backup_wait_min = max(0, int(round((catchable[1][0] - ready_dt).total_seconds() / 60.0)))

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
                        "missed_by_min": missed_by_min,
                        "status": status,
                    }
                )

                ride_k = int(legs[k].get("ride_min") or 0)
                alight_dt_next = caught_dt + timedelta(minutes=ride_k) if k < len(legs) - 1 else None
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
                        "ride_min": ride_k if k < len(legs) - 1 else None,
                        "platform": caught_eta.get("platform"),
                        "remark_tc": caught_eta.get("remark_tc", ""),
                        "remark_en": caught_eta.get("remark_en", ""),
                    }
                )
                alight_dt_prev = alight_dt_next or caught_dt
            else:
                all_connected = False
                last_eta_iso = next_candidates[-1][0].isoformat() if next_candidates else None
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
                        "missed_by_min": missed_by_min,
                        "last_known_eta_iso": last_eta_iso,
                        "status": "no_eta",
                    }
                )
                timeline_legs.append(
                    {
                        "leg_index": k,
                        "operator": legs[k]["operator"],
                        "route_key": legs[k]["route_key"],
                        "board_eta_iso": None,
                        "board_in_min": None,
                        "alight_eta_iso": None,
                        "alight_in_min": None,
                        "ride_min": None,
                        "platform": None,
                        "remark_tc": "",
                        "remark_en": "",
                    }
                )
                break

        journeys.append(
            {
                "option_index": opt_idx,
                "all_connected": all_connected,
                "total_transfer_wait_min": total_wait_min if all_connected else None,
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
