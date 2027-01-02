"""Application configuration and verified Hong Kong official open data endpoints."""

from pathlib import Path
import os

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
FRONTEND_DIR = ROOT_DIR / "frontend"
DB_PATH = Path(os.environ.get("HKTG_DB_PATH", str(DATA_DIR / "hk_transport.db")))

APP_VERSION = "1.7.4"

HOST = os.environ.get("HKTG_HOST", "0.0.0.0")
PORT = int(os.environ.get("HKTG_PORT", "8788"))

# ETA in-memory cache TTL in seconds
ETA_CACHE_TTL_SEC = 15

# Default urban walking speed in meters per minute (~4.5 km/h)
WALK_SPEED_M_PER_MIN = 75.0

# Verified official HKSAR Government / operator open data endpoints
URLS = {
    "kmb_base": "https://data.etabus.gov.hk/v1/transport/kmb",
    "ctb_base": "https://rt.data.gov.hk/v2/transport/citybus",
    "gmb_base": "https://data.etagmb.gov.hk",
    "mtr_eta": "https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php",
    "lrt_eta": "https://rt.data.gov.hk/v1/transport/mtr/lrt/getSchedule",
    "mtr_bus_eta": "https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule",
    "mtr_lines_csv": "https://opendata.mtr.com.hk/data/mtr_lines_and_stations.csv",
    "lrt_routes_csv": "https://opendata.mtr.com.hk/data/light_rail_routes_and_stops.csv",
    "mtr_bus_routes_csv": "https://opendata.mtr.com.hk/data/mtr_bus_routes.csv",
    "mtr_bus_stops_csv": "https://opendata.mtr.com.hk/data/mtr_bus_stops.csv",
    "landsd_location_search": "https://www.map.gov.hk/gs/api/v1.0.0/locationSearch",
    "landsd_geodetic_transform": "https://www.geodetic.gov.hk/transform/v2/",
    "td_gtfs_zip": "https://static.data.gov.hk/td/pt-headway-en/gtfs.zip",
}

OPERATORS = ("KMB", "CTB", "MTR", "GMB", "LRT", "MTR_BUS")

# Official MTR line bilingual names and brand colors
MTR_LINES = {
    "AEL": {"tc": "機場快綫", "en": "Airport Express", "color": "#007078"},
    "TCL": {"tc": "東涌綫", "en": "Tung Chung Line", "color": "#F38B00"},
    "TML": {"tc": "屯馬綫", "en": "Tuen Ma Line", "color": "#9A3B26"},
    "TKL": {"tc": "將軍澳綫", "en": "Tseung Kwan O Line", "color": "#6B208B"},
    "EAL": {"tc": "東鐵綫", "en": "East Rail Line", "color": "#5EB6E4"},
    "SIL": {"tc": "南港島綫", "en": "South Island Line", "color": "#B5BD00"},
    "TWL": {"tc": "荃灣綫", "en": "Tsuen Wan Line", "color": "#E60012"},
    "ISL": {"tc": "港島綫", "en": "Island Line", "color": "#0075C2"},
    "KTL": {"tc": "觀塘綫", "en": "Kwun Tong Line", "color": "#00AB4E"},
    "DRL": {"tc": "迪士尼綫", "en": "Disneyland Resort Line", "color": "#F550A6"},
}

DEFAULT_BOOKMARK_GROUPS = [
    ("返工", "briefcase", 0),
    ("放工", "home", 1),
    ("屋企附近", "map-pin", 2),
]
