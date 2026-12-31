"""Nearby stops discovery and live ETA grouping service."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Dict, List, Optional, Sequence

from ..db import Database
from ..geo import estimate_walk_minutes
from .eta_service import EtaService


def get_nearby_stops_with_etas(
    db: Database,
    eta_service: EtaService,
    lat: float,
    lng: float,
    radius_m: float = 400.0,
    operators: Optional[Sequence[str]] = None,
    limit: int = 24,
    bypass_cache: bool = False,
) -> Dict[str, Any]:
    stops = db.find_nearby_stops(lat=lat, lng=lng, radius_m=radius_m, operators=operators, limit=limit)
    if not stops:
        return {"lat": lat, "lng": lng, "radius_m": radius_m, "stops": []}

    # Fetch ETAs concurrently across nearby stops
    eta_map: Dict[tuple, List[Dict[str, Any]]] = {}
    with ThreadPoolExecutor(max_workers=min(10, len(stops))) as pool:
        futs = {
            pool.submit(eta_service.get_stop_etas, s["operator"], s["stop_id"], bypass_cache): (
                s["operator"],
                s["stop_id"],
            )
            for s in stops
        }
        for fut in as_completed(futs):
            key = futs[fut]
            try:
                eta_map[key] = fut.result()
            except Exception:
                eta_map[key] = []

    enriched = []
    for s in stops:
        op = s["operator"]
        sid = s["stop_id"]
        raw_etas = eta_map.get((op, sid), [])
        static_routes = db.get_routes_at_stop(op, sid)
        grouped = _group_etas_by_route(op, sid, raw_etas, static_routes)
        enriched.append(
            {
                **s,
                "walk_min": estimate_walk_minutes(s["distance_m"]),
                "routes": grouped,
            }
        )

    return {
        "lat": lat,
        "lng": lng,
        "radius_m": radius_m,
        "stops": enriched,
    }


def _group_etas_by_route(
    operator: str,
    stop_id: str,
    raw_etas: List[Dict[str, Any]],
    static_routes: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    static_by_key = {r["route_key"]: r for r in static_routes}
    groups: Dict[tuple, Dict[str, Any]] = {}

    for e in raw_etas:
        rk = e["route_key"]
        dest_key = e["dest_tc"] or e["dest_en"]
        gkey = (e["route_code"], e["direction"], dest_key)
        if gkey not in groups:
            sr = static_by_key.get(rk)
            groups[gkey] = {
                "operator": operator,
                "route_code": e["route_code"],
                "route_key": rk,
                "direction": e["direction"],
                "stop_id": stop_id,
                "dest_tc": e["dest_tc"] or (sr["dest_tc"] if sr else ""),
                "dest_en": e["dest_en"] or (sr["dest_en"] if sr else ""),
                "color": e.get("color") or (sr["extra"].get("color") if sr else None),
                "joint_operated": bool(e.get("joint_operated")),
                "etas": [],
            }
        if e.get("joint_operated"):
            groups[gkey]["joint_operated"] = True
        if len(groups[gkey]["etas"]) < 3:
            groups[gkey]["etas"].append(
                {
                    "eta_min": e["eta_min"],
                    "eta_iso": e["eta_iso"],
                    "eta_operator": e.get("eta_operator") or operator,
                    "joint_operated": bool(e.get("joint_operated")),
                    "platform": e.get("platform"),
                    "train_length": e.get("train_length"),
                    "remark_tc": e.get("remark_tc", ""),
                    "remark_en": e.get("remark_en", ""),
                }
            )

    # Also include static routes at the stop that currently have no live ETA (so user still sees them)
    seen_codes_dirs = {(g["route_code"], g["direction"]) for g in groups.values()}
    for sr in static_routes:
        if (sr["route_code"], sr["direction"]) not in seen_codes_dirs:
            gkey = (sr["route_code"], sr["direction"], sr["dest_tc"])
            groups[gkey] = {
                "operator": operator,
                "route_code": sr["route_code"],
                "route_key": sr["route_key"],
                "direction": sr["direction"],
                "stop_id": stop_id,
                "dest_tc": sr["dest_tc"],
                "dest_en": sr["dest_en"],
                "color": sr["extra"].get("color"),
                "etas": [],
            }

    result = list(groups.values())
    result.sort(
        key=lambda g: (
            len(g["etas"]) == 0 or g["etas"][0]["eta_min"] is None,
            g["etas"][0]["eta_min"] if g["etas"] and g["etas"][0]["eta_min"] is not None else 9999,
            g["route_code"],
        )
    )
    return result
