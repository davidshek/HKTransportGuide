"""Shared utilities and Lands Department geocoding for transport providers."""

from datetime import datetime, timedelta, timezone
import re
import urllib.parse
from typing import Any, Dict, List, Optional, Tuple

from ..config import URLS
from ..geo import hk80_to_wgs84
from ..http_client import get_json

HK_TZ = timezone(timedelta(hours=8))


def now_hk() -> datetime:
    return datetime.now(HK_TZ)


def parse_iso_eta(eta_str: Optional[str], ref_now: Optional[datetime] = None) -> Tuple[Optional[str], Optional[int]]:
    """Parse ISO 8601 or 'YYYY-MM-DD HH:MM:SS' timestamp into (iso_str, eta_min)."""
    if not eta_str:
        return None, None
    s = str(eta_str).strip()
    if not s:
        return None, None
    now = ref_now or now_hk()
    dt: Optional[datetime] = None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=HK_TZ)
        else:
            dt = dt.astimezone(HK_TZ)
    except ValueError:
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
            try:
                dt = datetime.strptime(s, fmt).replace(tzinfo=HK_TZ)
                break
            except ValueError:
                continue
    if dt is None:
        return None, None
    diff_sec = (dt - now).total_seconds()
    eta_min = max(0, int(round(diff_sec / 60.0)))
    return dt.isoformat(), eta_min


def make_eta(
    *,
    operator: str,
    route_code: str,
    route_key: str,
    direction: str,
    stop_id: str,
    dest_tc: str = "",
    dest_en: str = "",
    eta_iso: Optional[str] = None,
    eta_min: Optional[int] = None,
    platform: Optional[str] = None,
    train_length: Optional[int] = None,
    remark_tc: str = "",
    remark_en: str = "",
    seq: int = 1,
    color: Optional[str] = None,
) -> Dict[str, Any]:
    return {
        "operator": operator,
        "route_code": str(route_code),
        "route_key": str(route_key),
        "direction": str(direction),
        "stop_id": str(stop_id),
        "dest_tc": dest_tc or "",
        "dest_en": dest_en or "",
        "eta_iso": eta_iso,
        "eta_min": eta_min,
        "platform": platform,
        "train_length": train_length,
        "remark_tc": remark_tc or "",
        "remark_en": remark_en or "",
        "seq": seq,
        "color": color,
    }


def search_hk_places(query: str, limit: int = 8) -> List[Dict[str, Any]]:
    """Query HKSAR Lands Department Location Search API and convert HK80 -> WGS84."""
    q = query.strip()
    if not q:
        return []
    url = f"{URLS['landsd_location_search']}?q={urllib.parse.quote(q)}"
    try:
        items = get_json(url, timeout=10.0, retries=1)
    except Exception:
        return []
    if not isinstance(items, list):
        return []
    out: List[Dict[str, Any]] = []
    seen = set()
    for it in items:
        x = it.get("x")
        y = it.get("y")
        if x is None or y is None:
            continue
        try:
            lat, lng = hk80_to_wgs84(float(x), float(y))
        except Exception:
            continue
        name_tc = (it.get("nameZH") or it.get("addressZH") or "").strip()
        name_en = (it.get("nameEN") or it.get("addressEN") or "").strip()
        key = (name_tc, round(lat, 4), round(lng, 4))
        if key in seen:
            continue
        seen.add(key)
        out.append(
            {
                "name_tc": name_tc or name_en,
                "name_en": name_en or name_tc,
                "district_tc": it.get("districtZH") or "",
                "district_en": it.get("districtEN") or "",
                "lat": lat,
                "lng": lng,
            }
        )
        if len(out) >= limit:
            break
    return out


def resolve_station_coords(
    name_tc: str,
    name_en: str,
    kind: str = "mtr",
) -> Optional[Tuple[float, float]]:
    """Resolve official WGS84 coordinates for an MTR or Light Rail station via LandsD Location Search."""
    if kind == "lrt":
        queries = [
            f"輕鐵{name_tc}站",
            f"{name_tc}輕鐵站",
            f"{name_en} Light Rail Stop",
            f"{name_tc}站",
        ]
        # Northwest NT bounding box for Light Rail sanity check
        lat_min, lat_max, lng_min, lng_max = 22.35, 22.49, 113.94, 114.07
    else:
        queries = [
            f"港鐵{name_tc}站",
            f"{name_tc}站",
            f"{name_en} MTR Station",
            f"{name_en} Station",
        ]
        lat_min, lat_max, lng_min, lng_max = 22.15, 22.56, 113.82, 114.44

    for q in queries:
        results = search_hk_places(q, limit=10)
        # Prefer results whose name or address directly mentions the station
        best = None
        for r in results:
            if not (lat_min <= r["lat"] <= lat_max and lng_min <= r["lng"] <= lng_max):
                continue
            ntc = r["name_tc"]
            nen = r["name_en"].lower()
            if kind == "lrt":
                if ("輕鐵" in ntc or "light rail" in nen) and (name_tc in ntc or name_en.lower() in nen):
                    return (r["lat"], r["lng"])
            else:
                if (name_tc in ntc or name_en.lower() in nen) and (
                    "站" in ntc or "station" in nen or "mtr" in nen
                ):
                    if "港鐵" in ntc or "mtr" in nen or ntc.endswith(f"{name_tc}站"):
                        return (r["lat"], r["lng"])
                    if best is None:
                        best = (r["lat"], r["lng"])
            if best is None and (name_tc in ntc or name_en.lower() in nen):
                best = (r["lat"], r["lng"])
        if best is not None:
            return best
    return None


def parse_lrt_minutes(time_en: str, time_ch: str) -> Optional[int]:
    """Parse Light Rail time strings such as '3 mins', '1 min', 'Arriving', 'Departing', '-'."""
    en = (time_en or "").strip().lower()
    ch = (time_ch or "").strip()
    if en in ("-", "") and ch in ("-", ""):
        return None
    if any(k in en for k in ("arriving", "departing")) or any(k in ch for k in ("即將", "正在", "將到達", "到達")):
        return 0
    m = re.search(r"(\d+)", en or ch)
    if m:
        return int(m.group(1))
    return None
