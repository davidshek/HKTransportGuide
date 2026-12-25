"""Unit tests for all 6 Hong Kong transport provider parsers and geo math."""

from datetime import datetime, timedelta, timezone
import unittest

from backend.geo import estimate_ride_minutes, estimate_walk_minutes, haversine_m, hk80_to_wgs84
from backend.providers import ctb, gmb, kmb, lrt, mtr, mtr_bus
from backend.providers.base import HK_TZ, parse_lrt_minutes

REF_NOW = datetime(2026, 12, 25, 11, 0, 0, tzinfo=HK_TZ)


class TestGeoUtilities(unittest.TestCase):
    def test_hk80_to_wgs84_matches_official_geodetic_api(self):
        # Live-verified against https://www.geodetic.gov.hk/transform/v2/?inSys=hkgrid&outSys=wgsgeog&e=834315&n=815950
        # Official output: {"wgsLat": 22.282427659, "wgsLong": 114.157923579}
        lat, lng = hk80_to_wgs84(834315.0, 815950.0)
        err_m = haversine_m(lat, lng, 22.282427659, 114.157923579)
        self.assertLess(err_m, 15.0, f"HK80->WGS84 error too large: {err_m}m")

    def test_walk_and_ride_estimates(self):
        self.assertEqual(estimate_walk_minutes(0), 1)
        self.assertEqual(estimate_walk_minutes(150), 3)  # ceil(150/75)=2 + 1 crossing buffer
        self.assertGreaterEqual(estimate_ride_minutes(4500, 6, "KMB"), 15)
        self.assertLess(estimate_ride_minutes(4500, 4, "MTR"), estimate_ride_minutes(4500, 6, "KMB"))


class TestProviderParsers(unittest.TestCase):
    def test_kmb_eta_parser(self):
        payload = [
            {
                "co": "KMB",
                "route": "271",
                "dir": "O",
                "service_type": 1,
                "seq": 3,
                "dest_tc": "富亨",
                "dest_en": "FU HENG",
                "eta_seq": 1,
                "eta": "2026-12-25T11:05:00+08:00",
                "rmk_tc": "",
                "rmk_en": "",
            },
            {
                "co": "KMB",
                "route": "271",
                "dir": "I",
                "service_type": 1,
                "seq": 3,
                "dest_tc": "佐敦",
                "dest_en": "JORDAN",
                "eta_seq": 1,
                "eta": "2026-12-25T11:08:00+08:00",
                "rmk_tc": "原定班次",
                "rmk_en": "Scheduled",
            },
        ]
        res = kmb.parse_eta_payload(payload, stop_id="STOP1", direction_filter="O", ref_now=REF_NOW)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["route_code"], "271")
        self.assertEqual(res[0]["eta_min"], 5)
        self.assertEqual(res[0]["dest_tc"], "富亨")

    def test_ctb_eta_parser(self):
        payload = [
            {
                "co": "CTB",
                "route": "969",
                "dir": "O",
                "stop": "001122",
                "dest_tc": "銅鑼灣（摩頓臺）",
                "dest_en": "Causeway Bay",
                "eta": "2026-12-25T11:04:00+08:00",
                "eta_seq": 1,
                "rmk_tc": "",
                "rmk_en": "",
            }
        ]
        res = ctb.parse_eta_payload(payload, stop_id="001122", route_code="969", direction_filter="O", ref_now=REF_NOW)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["operator"], "CTB")
        self.assertEqual(res[0]["eta_min"], 4)

    def test_gmb_eta_parser(self):
        data = {
            "stop_id": 20003337,
            "enabled": True,
            "eta": [
                {
                    "eta_seq": 1,
                    "diff": 6,
                    "timestamp": "2026-12-25T11:06:00+08:00",
                    "remarks_tc": "未開出",
                    "remarks_en": "Scheduled",
                }
            ],
        }
        res = gmb.parse_route_stop_eta_payload(
            data, route_id=2000410, route_seq=1, stop_id="20003337", route_code="69", dest_tc="鰂魚涌", ref_now=REF_NOW
        )
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["operator"], "GMB")
        self.assertEqual(res[0]["eta_min"], 6)
        self.assertEqual(res[0]["route_code"], "69")

    def test_mtr_schedule_parser(self):
        payload = {
            "status": 1,
            "data": {
                "TWL-CEN": {
                    "UP": [
                        {"seq": "1", "dest": "TSW", "plat": "2", "time": "2026-12-25 11:02:00", "ttnt": "2", "valid": "Y"},
                        {"seq": "2", "dest": "TSW", "plat": "1", "time": "2026-12-25 11:06:00", "ttnt": "6", "valid": "Y"},
                    ],
                    "DOWN": [],
                }
            },
        }
        names = {"TSW": ("荃灣站", "Tsuen Wan")}
        res = mtr.parse_schedule_payload(payload, "TWL", "CEN", direction_filter="UT", station_names=names, ref_now=REF_NOW)
        self.assertEqual(len(res), 2)
        self.assertEqual(res[0]["dest_tc"], "荃灣站")
        self.assertEqual(res[0]["platform"], "2")
        self.assertEqual(res[0]["eta_min"], 2)

    def test_lrt_schedule_parser(self):
        self.assertEqual(parse_lrt_minutes("Arriving", "即將抵達"), 0)
        self.assertEqual(parse_lrt_minutes("3 mins", "3 分鐘"), 3)
        self.assertIsNone(parse_lrt_minutes("-", "-"))

        payload = {
            "status": 1,
            "platform_list": [
                {
                    "platform_id": 2,
                    "route_list": [
                        {
                            "route_no": "507",
                            "dest_en": "Tin King",
                            "dest_ch": "田景",
                            "time_en": "3 mins",
                            "time_ch": "3 分鐘",
                            "train_length": 2,
                        }
                    ],
                }
            ],
        }
        res = lrt.parse_schedule_payload(payload, stop_id="1", route_filter="507", ref_now=REF_NOW)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["train_length"], 2)
        self.assertEqual(res[0]["platform"], "2")
        self.assertEqual(res[0]["eta_min"], 3)

    def test_mtr_bus_parser_handles_terminal_departure_sentinel(self):
        payload = {
            "routeName": "K12",
            "busStop": [
                {
                    "busStopId": "K12-D010",
                    "bus": [
                        {
                            "arrivalTimeInSecond": "108000",
                            "arrivalTimeText": "",
                            "departureTimeInSecond": "180",
                            "departureTimeText": "3 分鐘",
                            "isScheduled": "1",
                            "busRemark": None,
                        },
                        {
                            "arrivalTimeInSecond": "420",
                            "arrivalTimeText": "7 分鐘",
                            "departureTimeInSecond": "420",
                            "departureTimeText": "7 分鐘",
                            "isScheduled": "0",
                            "busRemark": None,
                        },
                    ],
                }
            ],
        }
        res = mtr_bus.parse_schedule_payload(payload, route_code="K12", stop_id_filter="K12-D010", ref_now=REF_NOW)
        self.assertEqual(len(res), 2)
        self.assertEqual(res[0]["eta_min"], 3)
        self.assertEqual(res[1]["eta_min"], 7)


if __name__ == "__main__":
    unittest.main()
