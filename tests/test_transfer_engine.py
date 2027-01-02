"""Unit tests for multi-leg overlapping transfer stop discovery & cascading wait-time calculation."""

from datetime import datetime, timedelta
from pathlib import Path
import tempfile
import unittest

from backend.db import Database
from backend.providers.base import HK_TZ
from backend.services.sync_manager import SyncManager
from backend.services.transfer import compute_cascading_journeys, find_transfer_candidates

REF_NOW = datetime(2026, 12, 25, 11, 0, 0, tzinfo=HK_TZ)


def eta_item(op, rc, rk, sid, minutes_from_now):
    dt = REF_NOW + timedelta(minutes=minutes_from_now)
    return {
        "operator": op,
        "route_code": rc,
        "route_key": rk,
        "stop_id": sid,
        "eta_min": minutes_from_now,
        "eta_iso": dt.isoformat(),
        "platform": None,
        "remark_tc": "",
        "remark_en": "",
    }


class TestTransferEngine(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.tmp.name) / "transfer.db")
        self.sync = SyncManager(self.db)

        # Seed a 3-leg corridor: GMB 20A -> MTR EAL -> CTB 969
        self.db.upsert_stops(
            [
                # Leg 1 (GMB 20A): Origin -> Tai Po Market Station (overlapping MTR TAP)
                ("GMB", "G1", "大埔中心", "Tai Po Centre", 22.4510, 114.1700, "{}"),
                ("GMB", "G2", "大埔墟站小巴總站", "Tai Po Market Station GMB", 22.4446, 114.1704, "{}"),
                # Leg 2 (MTR EAL): Tai Po Market -> Kowloon Tong -> Admiralty
                ("MTR", "TAP", "大埔墟站", "Tai Po Market", 22.4445, 114.1705, "{}"),
                ("MTR", "KOT", "九龍塘站", "Kowloon Tong", 22.3369, 114.1761, "{}"),
                ("MTR", "ADM", "金鐘站", "Admiralty", 22.2790, 114.1655, "{}"),
                # Leg 3 (CTB 969): Admiralty -> Causeway Bay
                ("CTB", "C_ADM", "金鐘站 (海富中心)", "Admiralty (Admiralty Centre)", 22.2794, 114.1658, "{}"),
                ("CTB", "C_CWB", "銅鑼灣", "Causeway Bay", 22.2801, 114.1850, "{}"),
            ]
        )
        self.db.upsert_routes(
            [
                ("GMB", "1001:1", "20A", "1", "NT", "大埔中心", "Tai Po Centre", "大埔墟站", "Tai Po Market", '{"hydrated":true,"route_id":1001,"route_seq":1}'),
                ("MTR", "EAL:DT", "EAL", "DT", "DOWN", "羅湖", "Lo Wu", "金鐘", "Admiralty", "{}"),
                ("CTB", "969:O:1", "969", "O", "1", "天水圍", "Tin Shui Wai", "銅鑼灣", "Causeway Bay", "{}"),
            ]
        )
        self.db.replace_route_stops("GMB", "1001:1", [(1, "G1"), (2, "G2")])
        self.db.replace_route_stops("MTR", "EAL:DT", [(1, "TAP"), (2, "KOT"), (3, "ADM")])
        self.db.replace_route_stops("CTB", "969:O:1", [(1, "C_ADM"), (2, "C_CWB")])

    def tearDown(self):
        self.tmp.cleanup()

    def test_auto_find_overlapping_transfer_stops_3_legs(self):
        res = find_transfer_candidates(
            self.db,
            self.sync,
            legs=[
                {"operator": "GMB", "route_key": "1001:1", "board_stop_id": "G1"},
                {"operator": "MTR", "route_key": "EAL:DT"},
                {"operator": "CTB", "route_key": "969:O:1"},
            ],
            max_walk_m=350,
        )
        self.assertEqual(len(res["segments"]), 2)

        seg0 = res["segments"][0]["candidates"]
        self.assertTrue(len(seg0) >= 1)
        self.assertEqual(seg0[0]["alight_stop"]["stop_id"], "G2")
        self.assertEqual(seg0[0]["board_stop"]["stop_id"], "TAP")
        self.assertLess(seg0[0]["walk_distance_m"], 50)

        seg1 = res["segments"][1]["candidates"]
        self.assertTrue(len(seg1) >= 1)
        self.assertEqual(seg1[0]["alight_stop"]["stop_id"], "ADM")
        self.assertEqual(seg1[0]["board_stop"]["stop_id"], "C_ADM")
        self.assertLess(seg1[0]["walk_distance_m"], 100)

    def test_cascading_wait_time_before_boarding_3_legs(self):
        legs = [
            {"operator": "GMB", "route_key": "1001:1", "board_stop_id": "G1", "alight_stop_id": "G2", "ride_min": 6},
            {"operator": "MTR", "route_key": "EAL:DT", "board_stop_id": "TAP", "alight_stop_id": "ADM", "ride_min": 30},
            {"operator": "CTB", "route_key": "969:O:1", "board_stop_id": "C_ADM", "alight_stop_id": "C_CWB", "ride_min": 8},
        ]
        transfers = [{"walk_min": 2, "walk_distance_m": 20}, {"walk_min": 3, "walk_distance_m": 60}]
        leg_etas = [
            # Leg 1 departs at +3m, +10m
            [eta_item("GMB", "20A", "1001:1", "G1", 3), eta_item("GMB", "20A", "1001:1", "G1", 10)],
            # Leg 2 departs at +10m (missed by 1m if ready at +11m!), +15m (wait 4m -> smooth), +22m
            [
                eta_item("MTR", "EAL", "EAL:DT", "TAP", 10),
                eta_item("MTR", "EAL", "EAL:DT", "TAP", 15),
                eta_item("MTR", "EAL", "EAL:DT", "TAP", 22),
            ],
            # Leg 3: if caught EAL at +15m + 30m ride + 3m walk = ready at +48m -> catches +50m (wait 2m -> smooth)
            [
                eta_item("CTB", "969", "969:O:1", "C_ADM", 45),
                eta_item("CTB", "969", "969:O:1", "C_ADM", 50),
                eta_item("CTB", "969", "969:O:1", "C_ADM", 60),
            ],
        ]

        res = compute_cascading_journeys(legs, transfers, leg_etas, mode="before_boarding", ref_now=REF_NOW)
        j0 = res["journeys"][0]
        self.assertTrue(j0["all_connected"])
        # Leg 1 (+3) + 6m ride + 2m walk = +11m -> misses +10m by 1m, catches +15m (wait 4m), backup +22m
        self.assertEqual(j0["transfers"][0]["wait_min"], 4)
        self.assertEqual(j0["transfers"][0]["missed_by_min"], 1)
        self.assertEqual(j0["transfers"][0]["status"], "smooth")
        self.assertEqual(j0["transfers"][0]["backup_eta_iso"], (REF_NOW + timedelta(minutes=22)).isoformat())
        self.assertEqual(j0["legs"][0]["board_eta_iso"], (REF_NOW + timedelta(minutes=3)).isoformat())
        self.assertEqual(j0["legs"][0]["alight_eta_iso"], (REF_NOW + timedelta(minutes=9)).isoformat())
        # Leg 2 (+15) + 30m ride + 3m walk = +48m -> catches +50m (wait 2m), backup +60m
        self.assertEqual(j0["transfers"][1]["wait_min"], 2)
        self.assertEqual(j0["transfers"][1]["status"], "smooth")
        self.assertEqual(j0["transfers"][1]["backup_eta_iso"], (REF_NOW + timedelta(minutes=60)).isoformat())
        self.assertEqual(j0["legs"][2]["board_eta_iso"], (REF_NOW + timedelta(minutes=50)).isoformat())
        # Final leg has alight_stop_id="C_CWB" and ride_min=8 -> arrives at +58m, total journey = 58 - 3 = 55m
        self.assertEqual(j0["legs"][2]["alight_eta_iso"], (REF_NOW + timedelta(minutes=58)).isoformat())
        self.assertEqual(j0["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=58)).isoformat())
        self.assertEqual(j0["total_journey_min"], 55)
        self.assertEqual(j0["total_transfer_wait_min"], 6)

    def test_on_board_mode_uses_live_alighting_eta(self):
        legs = [
            {"operator": "KMB", "route_key": "271:O:1", "board_stop_id": "", "alight_stop_id": "S2", "ride_min": 15},
            {"operator": "MTR", "route_key": "EAL:DT", "board_stop_id": "TAP", "alight_stop_id": "ADM", "ride_min": 30},
        ]
        transfers = [{"walk_min": 2, "walk_distance_m": 80}]
        leg_etas = [
            # Already on board: arrives at alighting stop in +4m -> ready at MTR in +6m
            [eta_item("KMB", "271", "271:O:1", "S2", 4)],
            # MTR at +7m -> wait 1m (tight!)
            [eta_item("MTR", "EAL", "EAL:DT", "TAP", 7), eta_item("MTR", "EAL", "EAL:DT", "TAP", 14)],
        ]
        res = compute_cascading_journeys(legs, transfers, leg_etas, mode="on_board", ref_now=REF_NOW)
        j0 = res["journeys"][0]
        self.assertEqual(j0["transfers"][0]["wait_min"], 1)
        self.assertEqual(j0["transfers"][0]["status"], "tight")
        self.assertEqual(j0["transfers"][0]["backup_wait_min"], 8)
        self.assertEqual(j0["transfers"][0]["backup_eta_iso"], (REF_NOW + timedelta(minutes=14)).isoformat())
        # On-board mode with final leg ride_min=30 -> catches +7m, arrives final at +37m -> total_journey_min=37
        self.assertEqual(j0["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=37)).isoformat())
        self.assertEqual(j0["total_journey_min"], 37)

    def test_live_headway_projection_beyond_official_eta_window(self):
        # Simulates 33B -> 98 where rider arrives at +83m while 98 only reports +12m, +32m, +52m (20m headway)
        legs = [
            {"operator": "KMB", "route_key": "33B:O:1", "board_stop_id": "A", "alight_stop_id": "B", "ride_min": 66},
            {"operator": "KMB", "route_key": "98:O:1", "board_stop_id": "C", "alight_stop_id": "", "ride_min": 0},
        ]
        transfers = [{"walk_min": 3, "walk_distance_m": 20}]
        leg_etas = [
            [eta_item("KMB", "33B", "33B:O:1", "A", 14)],  # ready at 14 + 66 + 3 = +83m
            [
                eta_item("KMB", "98", "98:O:1", "C", 12),
                eta_item("KMB", "98", "98:O:1", "C", 32),
                eta_item("KMB", "98", "98:O:1", "C", 52),
            ],
        ]
        res = compute_cascading_journeys(legs, transfers, leg_etas, mode="before_boarding", ref_now=REF_NOW)
        j0 = res["journeys"][0]
        self.assertTrue(j0["all_connected"])
        self.assertTrue(j0["has_estimated"])
        tr0 = j0["transfers"][0]
        self.assertEqual(tr0["status"], "estimated")
        self.assertEqual(tr0["estimate_source"], "live_headway")
        self.assertEqual(tr0["headway_min"], 20)
        # Projected departures after +52m: +72m, +92m -> catches +92m, wait = 92 - 83 = 9m, backup +112m
        self.assertEqual(tr0["wait_min"], 9)
        self.assertEqual(tr0["backup_eta_iso"], (REF_NOW + timedelta(minutes=112)).isoformat())
        # No final destination stop specified on leg 2 -> final_alight_eta_iso and total_journey_min are None
        self.assertIsNone(j0["final_alight_eta_iso"])
        self.assertIsNone(j0["total_journey_min"])

    def test_single_leg_direct_before_boarding_and_on_board(self):
        legs = [
            {"operator": "KMB", "route_key": "98:O:1", "board_stop_id": "A", "alight_stop_id": "B", "ride_min": 17},
        ]
        # Before boarding: departs at +5m, +20m -> arrives at +22m, +37m, total journey = 17m
        res = compute_cascading_journeys(
            legs,
            transfers=[],
            leg_etas=[[eta_item("KMB", "98", "98:O:1", "A", 5), eta_item("KMB", "98", "98:O:1", "A", 20)]],
            mode="before_boarding",
            ref_now=REF_NOW,
        )
        self.assertEqual(len(res["journeys"]), 2)
        j0 = res["journeys"][0]
        self.assertTrue(j0["is_direct"])
        self.assertEqual(j0["transfers"], [])
        self.assertIsNone(j0["total_transfer_wait_min"])
        self.assertEqual(j0["legs"][0]["board_eta_iso"], (REF_NOW + timedelta(minutes=5)).isoformat())
        self.assertEqual(j0["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=22)).isoformat())
        self.assertEqual(j0["total_journey_min"], 17)

        # On board: arrives at alighting stop in +6m
        res_ob = compute_cascading_journeys(
            legs,
            transfers=[],
            leg_etas=[[eta_item("KMB", "98", "98:O:1", "B", 6)]],
            mode="on_board",
            ref_now=REF_NOW,
        )
        j_ob = res_ob["journeys"][0]
        self.assertTrue(j_ob["is_direct"])
        self.assertIsNone(j_ob["legs"][0]["board_eta_iso"])
        self.assertEqual(j_ob["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=6)).isoformat())
        self.assertEqual(j_ob["total_journey_min"], 6)

    def test_on_board_filters_earlier_bus_ahead_using_remaining_ride_min(self):
        # Simulates CTB 790: alighting stop has buses at +2m (earlier bus ahead!), +23m (user's bus), +45m
        legs = [
            {
                "operator": "CTB",
                "route_key": "790:I:1",
                "board_stop_id": "",
                "alight_stop_id": "002928",
                "ride_min": 0,
                "onboard_est_remaining_min": 22,
            },
        ]
        leg_etas = [
            [
                eta_item("CTB", "790", "790:I:1", "002928", 2),
                eta_item("CTB", "790", "790:I:1", "002928", 23),
                eta_item("CTB", "790", "790:I:1", "002928", 45),
            ]
        ]
        res = compute_cascading_journeys(legs, transfers=[], leg_etas=leg_etas, mode="on_board", ref_now=REF_NOW)
        self.assertEqual(len(res["journeys"]), 2)
        j0 = res["journeys"][0]
        # +2m earlier bus ahead must be excluded -> matched to +23m live bus!
        self.assertFalse(j0["has_estimated"])
        self.assertEqual(j0["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=23)).isoformat())
        self.assertEqual(j0["total_journey_min"], 23)

        # If all live buses at alighting stop are earlier than user's remaining ride -> fallback to estimated
        res_est = compute_cascading_journeys(
            legs,
            transfers=[],
            leg_etas=[[eta_item("CTB", "790", "790:I:1", "002928", 2), eta_item("CTB", "790", "790:I:1", "002928", 8)]],
            mode="on_board",
            ref_now=REF_NOW,
        )
        j_est = res_est["journeys"][0]
        self.assertTrue(j_est["has_estimated"])
        self.assertTrue(j_est["legs"][0]["estimated"])
        self.assertEqual(j_est["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=22)).isoformat())

    def test_filters_departed_stale_etas_older_than_30s(self):
        legs = [
            {"operator": "KMB", "route_key": "98:O:1", "board_stop_id": "A", "alight_stop_id": "B", "ride_min": 17},
            {"operator": "KMB", "route_key": "269C:O:1", "board_stop_id": "C", "alight_stop_id": "D", "ride_min": 35},
        ]
        transfers = [{"walk_min": 3, "walk_distance_m": 73}]
        leg_etas = [
            # First ETA already departed 2 minutes ago -> must be dropped; next valid is +10m
            [eta_item("KMB", "98", "98:O:1", "A", -2), eta_item("KMB", "98", "98:O:1", "A", 10)],
            [eta_item("KMB", "269C", "269C:O:1", "C", 35), eta_item("KMB", "269C", "269C:O:1", "C", 55)],
        ]
        res = compute_cascading_journeys(legs, transfers, leg_etas, mode="before_boarding", ref_now=REF_NOW)
        self.assertEqual(len(res["journeys"]), 1)
        j0 = res["journeys"][0]
        self.assertEqual(j0["legs"][0]["board_eta_iso"], (REF_NOW + timedelta(minutes=10)).isoformat())
        # +10m board + 17m ride + 3m walk = +30m ready -> catches +35m (wait 5m), arrives final at +70m, journey = 60m
        self.assertEqual(j0["transfers"][0]["wait_min"], 5)
        self.assertEqual(j0["final_alight_eta_iso"], (REF_NOW + timedelta(minutes=70)).isoformat())
        self.assertEqual(j0["total_journey_min"], 60)

    def test_after_last_bus_warning_from_official_timetable(self):
        late_now = datetime(2026, 12, 25, 23, 30, 0, tzinfo=HK_TZ)
        legs = [
            {"operator": "KMB", "route_key": "33B:O:1", "board_stop_id": "A", "alight_stop_id": "B", "ride_min": 30},
            {"operator": "KMB", "route_key": "98:O:1", "board_stop_id": "C", "alight_stop_id": "", "ride_min": 0},
        ]
        transfers = [{"walk_min": 3, "walk_distance_m": 20}]
        leg_etas = [
            [{"operator": "KMB", "route_code": "33B", "route_key": "33B:O:1", "stop_id": "A", "eta_min": 10, "eta_iso": (late_now + timedelta(minutes=10)).isoformat()}],
            [],
        ]
        tt_leg2 = {"schedule": {"weekday": {"first": "06:00", "last": "23:30", "periods": [{"start": "20:00", "end": "23:30", "min_hw": 20, "max_hw": 20}]}}}
        res = compute_cascading_journeys(legs, transfers, leg_etas, mode="before_boarding", ref_now=late_now, leg_timetables=[None, tt_leg2])
        self.assertEqual(res["journeys"][0]["transfers"][0]["status"], "after_last_bus")
        self.assertEqual(res["journeys"][0]["transfers"][0]["last_bus"], "23:30")

    def test_segmented_speed_model_faster_on_expressway_hops(self):
        from backend.geo import estimate_segmented_ride_minutes

        # 10 km with 1 expressway hop vs 10 km with 25 dense urban stops
        express_stops = [
            {"lat": 22.3680, "lng": 114.1100},
            {"lat": 22.3680, "lng": 114.2070},  # ~10 km highway hop
        ]
        urban_stops = [{"lat": 22.3680, "lng": 114.1100 + i * (0.097 / 24)} for i in range(25)]
        t_express = estimate_segmented_ride_minutes(express_stops, "KMB")
        t_urban = estimate_segmented_ride_minutes(urban_stops, "KMB")
        self.assertLess(t_express, 20)
        self.assertGreater(t_urban, 40)

    def test_joint_kmb_ctb_route_merges_only_matching_direction_and_proximity(self):
        from unittest.mock import patch
        from backend.services.eta_service import EtaService

        # Seed true joint cross-harbour route 619 (KMB O <-> CTB I) + opposite CTB O + unrelated same-number route 1
        self.db.upsert_stops(
            [
                ("KMB", "K_KT", "觀塘游泳池", "Kwun Tong Swimming Pool", 22.3106, 114.2294, "{}"),
                ("KMB", "K_CEN", "中環(港澳碼頭)", "Central (Macau Ferry)", 22.2877, 114.1516, "{}"),
                ("CTB", "C_KT", "觀塘游泳池, 鯉魚門道", "Kwun Tong Swimming Pool", 22.3107, 114.2295, "{}"),
                ("CTB", "C_CEN", "中環(港澳碼頭)", "Central (Macau Ferry)", 22.2878, 114.1518, "{}"),
                ("CTB", "C_SL", "順利", "Shun Lee", 22.3324, 114.2266, "{}"),
                ("KMB", "K_TST", "尖沙咀碼頭", "Star Ferry", 22.2939, 114.1691, "{}"),
                ("CTB", "C_HV", "跑馬地(上)", "Happy Valley", 22.2690, 114.1840, "{}"),
            ]
        )
        self.db.upsert_routes(
            [
                ("KMB", "619:O:1", "619", "O", "1", "順利", "Shun Lee", "中環(港澳碼頭)", "Central", "{}"),
                ("CTB", "619:I:1", "619", "I", "1", "順利", "Shun Lee", "中環(港澳碼頭)", "Central", "{}"),
                ("CTB", "619:O:1", "619", "O", "1", "中環(港澳碼頭)", "Central", "順利", "Shun Lee", "{}"),
                ("KMB", "1:O:1", "1", "O", "1", "尖沙咀", "TST", "竹園", "Chuk Yuen", "{}"),
                ("CTB", "1:O:1", "1", "O", "1", "跑馬地", "Happy Valley", "堅尼地城", "Kennedy Town", "{}"),
            ]
        )
        self.db.replace_route_stops("KMB", "619:O:1", [(1, "K_KT"), (2, "K_CEN")])
        self.db.replace_route_stops("CTB", "619:I:1", [(1, "C_KT"), (2, "C_CEN")])
        self.db.replace_route_stops("CTB", "619:O:1", [(1, "C_CEN"), (2, "C_SL")])
        self.db.replace_route_stops("KMB", "1:O:1", [(1, "K_TST")])
        self.db.replace_route_stops("CTB", "1:O:1", [(1, "C_HV")])

        svc = EtaService(self.db)
        # True joint route matches CTB 619:I:1 @ C_KT (NOT opposite CTB 619:O:1!)
        self.assertEqual(svc.find_joint_partner("KMB", "619:O:1", "K_KT"), ("CTB", "619:I:1", "C_KT"))
        # Unrelated same-number route 1 (Kowloon vs HK Island) must NOT match!
        self.assertIsNone(svc.find_joint_partner("KMB", "1:O:1", "K_TST"))

        # Mock live ETAs: KMB only at +54m, CTB at +13m and +25m -> merged chronologically with eta_operator tags
        with patch("backend.services.eta_service.kmb.get_route_stop_etas", return_value=[eta_item("KMB", "619", "619:O:1", "K_KT", 54)]), \
             patch("backend.services.eta_service.ctb.get_route_stop_etas", return_value=[eta_item("CTB", "619", "619:I:1", "C_KT", 13), eta_item("CTB", "619", "619:I:1", "C_KT", 25)]):
            merged = svc.get_route_stop_etas("KMB", "619:O:1", "K_KT", bypass_cache=True)

        self.assertEqual([e["eta_min"] for e in merged], [13, 25, 54])
        self.assertEqual([e["eta_operator"] for e in merged], ["CTB", "CTB", "KMB"])
        self.assertTrue(all(e["joint_operated"] for e in merged))

    def test_mtr_4tier_distance_model_and_before_first_bus_status(self):
        from backend.geo import estimate_segmented_ride_minutes

        # Urban dense MTR hops (12 stops ~1km each -> ~25-27m) vs long express hop (2 stops 10km -> ~8m)
        urban_mtr = [{"lat": 22.30 + i * 0.009, "lng": 114.17} for i in range(13)]
        t_urban_mtr = estimate_segmented_ride_minutes(urban_mtr, "MTR")
        self.assertGreaterEqual(t_urban_mtr, 24)
        self.assertLessEqual(t_urban_mtr, 30)

        express_mtr = [{"lat": 22.285, "lng": 114.158}, {"lat": 22.375, "lng": 114.158}]
        t_express_mtr = estimate_segmented_ride_minutes(express_mtr, "MTR")
        self.assertGreaterEqual(t_express_mtr, 7)
        self.assertLessEqual(t_express_mtr, 10)

        # before_first_bus status on Saturday 08:45 when first bus is 10:30
        sat_ref = datetime(2027, 1, 2, 8, 45, tzinfo=HK_TZ)
        legs = [
            {"operator": "KMB", "route_key": "98:O:1", "board_stop_id": "A", "alight_stop_id": "B", "ride_min": 15},
            {"operator": "KMB", "route_key": "X42C:I:1", "board_stop_id": "B", "alight_stop_id": "C", "ride_min": 30},
        ]
        tt_x42c = {
            "schedule": {
                "saturday": {
                    "first": "10:30",
                    "last": "19:00",
                    "periods": [{"start": "10:30", "end": "19:00", "min_hw": 30, "max_hw": 30}],
                    "departures": [],
                }
            }
        }
        leg0_eta = {
            "operator": "KMB",
            "route_code": "98",
            "route_key": "98:O:1",
            "stop_id": "A",
            "eta_iso": (sat_ref + timedelta(minutes=5)).isoformat(),
            "eta_min": 5,
            "platform": None,
            "remark_tc": "",
            "remark_en": "",
        }
        res = compute_cascading_journeys(
            legs,
            transfers=[{"walk_min": 2, "walk_distance_m": 40}],
            leg_etas=[[leg0_eta], []],
            mode="before_boarding",
            ref_now=sat_ref,
            leg_timetables=[None, tt_x42c],
        )
        tr0 = res["journeys"][0]["transfers"][0]
        self.assertEqual(tr0["status"], "before_first_bus")
        self.assertEqual(tr0["first_bus"], "10:30")

    def test_gmb_hydrate_route_by_id_recovers_missing_route(self):
        from unittest.mock import patch
        from backend.providers import gmb

        self.db.upsert_routes([("GMB", "CATALOG:NT:88G", "88G", "1", "NT", "新界專線小巴", "NT GMB", "點擊", "Tap", '{"region":"NT","hydrated":false}')])

        def fake_get_json(url, **kwargs):
            if url.endswith("/route/2008629"):
                return {
                    "data": [
                        {
                            "route_id": 2008629,
                            "region": "NT",
                            "route_code": "88G",
                            "description_tc": "額外班次",
                            "description_en": "Supplementary",
                            "directions": [{"route_seq": 1, "orig_tc": "葵芳站", "orig_en": "Kwai Fong", "dest_tc": "藍澄灣", "dest_en": "Rambler Crest"}],
                        }
                    ]
                }
            if url.endswith("/route-stop/2008629/1"):
                return {"data": {"route_stops": [{"stop_seq": 1, "stop_id": 20016826, "name_tc": "葵芳站", "name_en": "Kwai Fong"}]}}
            return {"data": {}}

        with patch("backend.providers.gmb.get_json", side_effect=fake_get_json):
            hydrated = gmb.hydrate_route_by_id(self.db, 2008629, fetch_coords=False)

        self.assertEqual(len(hydrated), 1)
        self.assertEqual(hydrated[0]["route_key"], "2008629:1")
        self.assertIsNone(self.db.get_route("GMB", "CATALOG:NT:88G"))
        self.assertEqual(len(self.db.get_route_stops("GMB", "2008629:1")), 1)


if __name__ == "__main__":
    unittest.main()
