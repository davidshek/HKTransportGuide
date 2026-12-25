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
        # Leg 1 (+3) + 6m ride + 2m walk = +11m -> misses +10m by 1m, catches +15m (wait 4m)
        self.assertEqual(j0["transfers"][0]["wait_min"], 4)
        self.assertEqual(j0["transfers"][0]["missed_by_min"], 1)
        self.assertEqual(j0["transfers"][0]["status"], "smooth")
        # Leg 2 (+15) + 30m ride + 3m walk = +48m -> catches +50m (wait 2m)
        self.assertEqual(j0["transfers"][1]["wait_min"], 2)
        self.assertEqual(j0["transfers"][1]["status"], "smooth")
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


if __name__ == "__main__":
    unittest.main()
