"""Geospatial utilities for Hong Kong coordinates, distances, and travel estimates."""

import math
from typing import Any, Dict, Sequence, Tuple

EARTH_RADIUS_M = 6371000.0

# Average commercial speeds (km/h) & dwell time per intermediate stop (min)
MODE_SPEED_KMH = {
    "MTR": 45.0,
    "LRT": 20.0,
    "KMB": 18.0,
    "CTB": 18.0,
    "MTR_BUS": 17.0,
    "GMB": 20.0,
}

MODE_WINDING = {
    "MTR": 1.08,
    "LRT": 1.12,
}

MODE_DWELL_MIN = {
    "MTR": 0.5,
    "LRT": 0.4,
    "KMB": 0.3,
    "CTB": 0.3,
    "MTR_BUS": 0.3,
    "GMB": 0.2,
}


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Return great-circle distance in meters between two WGS84 points."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlmb = math.radians(lng2 - lng1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlmb / 2.0) ** 2
    return 2.0 * EARTH_RADIUS_M * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def bounding_box(lat: float, lng: float, radius_m: float) -> Tuple[float, float, float, float]:
    """Return (min_lat, max_lat, min_lng, max_lng) around (lat, lng) for fast SQLite pre-filtering."""
    dlat = math.degrees(radius_m / EARTH_RADIUS_M)
    cos_lat = max(0.01, math.cos(math.radians(lat)))
    dlng = math.degrees(radius_m / (EARTH_RADIUS_M * cos_lat))
    return (lat - dlat, lat + dlat, lng - dlng, lng + dlng)


def hk80_to_wgs84(easting: float, northing: float) -> Tuple[float, float]:
    """Convert HK1980 Grid (Easting, Northing) to WGS84 (lat, lng).

    Implements the Hong Kong Lands Department Survey and Mapping Office
    Explanatory Notes on Geodetic Datums in Hong Kong (International 1924 ellipsoid
    Transverse Mercator inverse + official HK80->WGS84 shift dLat=-5.5", dLng=+8.8").
    """
    n0 = 819069.80
    e0 = 836694.05
    phi0 = math.radians(22.0 + 18.0 / 60.0 + 43.68 / 3600.0)
    lam0 = math.radians(114.0 + 10.0 / 60.0 + 42.80 / 3600.0)
    m0 = 1.0
    a = 6378388.0
    f = 1.0 / 297.0
    e2 = 2.0 * f - f * f

    a0 = 1.0 - e2 / 4.0 - 3.0 * (e2 ** 2) / 64.0
    a2 = (3.0 / 8.0) * (e2 + (e2 ** 2) / 4.0)
    a4 = (15.0 / 256.0) * (e2 ** 2)

    m_phi0 = a * (a0 * phi0 - a2 * math.sin(2.0 * phi0) + a4 * math.sin(4.0 * phi0))
    m_p = m_phi0 + (northing - n0) / m0

    # Solve meridian arc for footprint latitude phi_p via Newton-Raphson
    phi_p = m_p / (a * a0)
    for _ in range(8):
        f_val = a * (a0 * phi_p - a2 * math.sin(2.0 * phi_p) + a4 * math.sin(4.0 * phi_p)) - m_p
        df_val = a * (a0 - 2.0 * a2 * math.cos(2.0 * phi_p) + 4.0 * a4 * math.cos(4.0 * phi_p))
        phi_p -= f_val / df_val

    sin_p = math.sin(phi_p)
    cos_p = math.cos(phi_p)
    tan_p = math.tan(phi_p)

    v_p = a / math.sqrt(1.0 - e2 * sin_p * sin_p)
    rho_p = a * (1.0 - e2) / ((1.0 - e2 * sin_p * sin_p) ** 1.5)
    psi_p = v_p / rho_p

    de = easting - e0
    x = de / (m0 * v_p)

    lat_hk80 = phi_p - (tan_p / (m0 * rho_p)) * (de * x / 2.0) * (
        1.0 - (x ** 2) / 12.0 * (4.0 * psi_p * psi_p + psi_p - tan_p * tan_p)
    )
    lng_hk80 = lam0 + (x / cos_p) * (
        1.0 - (x ** 2) / 6.0 * (psi_p + 2.0 * tan_p * tan_p)
    )

    lat_wgs84 = math.degrees(lat_hk80) - (5.5 / 3600.0)
    lng_wgs84 = math.degrees(lng_hk80) + (8.8 / 3600.0)
    return (round(lat_wgs84, 6), round(lng_wgs84, 6))


def estimate_walk_minutes(distance_m: float, walk_speed_m_per_min: float = 75.0) -> int:
    """Estimate realistic HK transfer walking time in whole minutes."""
    if distance_m <= 25:
        return 1
    base = math.ceil(distance_m / walk_speed_m_per_min)
    # Add 1 min buffer for crosswalk / stairs / platform access when switching distinct stops
    return max(1, base + (1 if distance_m > 50 else 0))


def estimate_ride_minutes(distance_m: float, stop_count: int, operator: str) -> int:
    """Estimate segment ride time in minutes from route distance and stop count."""
    speed_kmh = MODE_SPEED_KMH.get(operator, 18.0)
    winding = MODE_WINDING.get(operator, 1.24)
    dwell = MODE_DWELL_MIN.get(operator, 0.3)
    eff_km = (max(0.0, distance_m) * winding) / 1000.0
    travel_min = (eff_km / speed_kmh) * 60.0 + max(0, stop_count - 1) * dwell
    return max(1, int(round(travel_min)))


def estimate_segmented_ride_minutes(stops_segment: Sequence[Dict[str, Any]], operator: str) -> int:
    """Estimate ride time using per-hop speed tiers (urban vs arterial vs highway/tunnel).

    For MTR, uses a 4-tier station-spacing physics model capturing urban accel/decel + dwell
    overhead on dense hops vs high-speed tunnel / suburban / express stretches.
    For HK buses/minibuses, long consecutive stop spacing (> 2 km) reliably indicates
    expressway or tunnel corridors (e.g., Lung Cheung Rd, Tolo Hwy, Tsuen Wan Rd, CHT/WHT),
    preventing long cross-district trips from being over-estimated at slow urban speeds.
    """
    pts = [s for s in stops_segment if s.get("lat") is not None and s.get("lng") is not None]
    if len(pts) < 2:
        return max(1, len(stops_segment))

    op = (operator or "KMB").upper()
    dwell = MODE_DWELL_MIN.get(op, 0.3)
    total_min = 0.0

    for i in range(len(pts) - 1):
        d = haversine_m(float(pts[i]["lat"]), float(pts[i]["lng"]), float(pts[i + 1]["lat"]), float(pts[i + 1]["lng"]))
        if op == "MTR":
            eff_km = (d * 1.08) / 1000.0
            if d >= 4500.0:
                speed_kmh = 92.0   # Long express / suburban stretches (TCL, AEL, EAL)
            elif d >= 2500.0:
                speed_kmh = 70.0   # Cross-harbour tunnel / fast inter-district runs
            elif d >= 1200.0:
                speed_kmh = 54.0   # Standard urban inter-station runs
            else:
                speed_kmh = 42.0   # Dense urban hops with heavy accel/decel share
            total_min += (eff_km / speed_kmh) * 60.0 + 0.70
        elif op == "LRT":
            eff_km = (d * 1.12) / 1000.0
            total_min += (eff_km / 20.0) * 60.0 + dwell
        else:
            # Road transport tiered speed model
            if d >= 2000.0:
                speed_kmh, winding = 52.0, 1.14  # Expressway / highway / tunnel hop
            elif d >= 800.0:
                speed_kmh, winding = 32.0, 1.18  # Primary arterial / trunk road
            else:
                speed_kmh, winding = 18.0, 1.24  # Dense urban street stops
            eff_km = (d * winding) / 1000.0
            total_min += (eff_km / speed_kmh) * 60.0 + dwell

    # Subtract final destination dwell
    end_dwell = 0.35 if op == "MTR" else dwell
    return max(1, int(round(max(1.0, total_min - end_dwell))))
