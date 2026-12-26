"""Unit tests for SQLite repository, nearby search, bookmarks CRUD, and JSON import/export."""

from pathlib import Path
import tempfile
import unittest

from backend.db import Database


class TestDatabaseAndBookmarks(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.tmp.name) / "test.db")
        self.db.upsert_stops(
            [
                ("KMB", "S1", "旺角站", "Mong Kok Station", 22.3193, 114.1694, "{}"),
                ("MTR", "MOK", "旺角站", "Mong Kok", 22.3195, 114.1696, "{}"),
                ("CTB", "C1", "中環交易廣場", "Exchange Square", 22.2836, 114.1583, "{}"),
            ]
        )
        self.db.upsert_routes(
            [
                ("KMB", "271:O:1", "271", "O", "1", "佐敦", "Jordan", "富亨", "Fu Heng", "{}"),
                ("MTR", "TWL:UT", "TWL", "UT", "UP", "中環", "Central", "荃灣", "Tsuen Wan", "{}"),
            ]
        )
        self.db.replace_route_stops("KMB", "271:O:1", [(1, "S1")])
        self.db.replace_route_stops("MTR", "TWL:UT", [(1, "MOK")])

    def tearDown(self):
        self.tmp.cleanup()

    def test_nearby_stops_spatial_filter(self):
        nearby = self.db.find_nearby_stops(22.3193, 114.1694, radius_m=300)
        ids = {(s["operator"], s["stop_id"]) for s in nearby}
        self.assertIn(("KMB", "S1"), ids)
        self.assertIn(("MTR", "MOK"), ids)
        self.assertNotIn(("CTB", "C1"), ids)

        kmb_only = self.db.find_nearby_stops(22.3193, 114.1694, radius_m=300, operators=["KMB"])
        self.assertEqual(len(kmb_only), 1)
        self.assertEqual(kmb_only[0]["stop_id"], "S1")

    def test_search_routes_and_stops(self):
        res = self.db.search_routes_and_stops("271")
        self.assertEqual(len(res["routes"]), 1)
        self.assertEqual(res["routes"][0]["route_code"], "271")

        res_stop = self.db.search_routes_and_stops("旺角")
        self.assertEqual(len(res_stop["stops"]), 2)

    def test_bookmark_groups_crud_and_export_import(self):
        groups = self.db.list_bookmark_groups()
        self.assertEqual(len(groups), 3)  # Default seeded groups

        custom = self.db.create_bookmark_group("週末路線", "star")
        bm = self.db.create_bookmark(
            custom["id"],
            "stop_route",
            "271 → 富亨 @ 旺角站",
            {"operator": "KMB", "route_key": "271:O:1", "stop_id": "S1"},
        )
        self.assertEqual(bm["group_id"], custom["id"])

        exported = self.db.export_bookmarks()
        self.assertEqual(exported["version"], 1)

        # Import into fresh DB
        db2 = Database(Path(self.tmp.name) / "test2.db")
        summary = db2.import_bookmarks(exported, replace=True)
        self.assertEqual(summary["imported_groups"], 4)
        self.assertEqual(summary["imported_bookmarks"], 1)

        groups2 = db2.list_bookmark_groups()
        weekend = next(g for g in groups2 if g["name"] == "週末路線")
        self.assertEqual(len(weekend["bookmarks"]), 1)
        self.assertEqual(weekend["bookmarks"][0]["title"], "271 → 富亨 @ 旺角站")

    def test_reorder_bookmarks_persists_sort_order(self):
        groups = self.db.list_bookmark_groups()
        gid = groups[0]["id"]
        b1 = self.db.create_bookmark(gid, "stop_route", "First", {"operator": "KMB"})
        b2 = self.db.create_bookmark(gid, "stop_route", "Second", {"operator": "CTB"})
        b3 = self.db.create_bookmark(gid, "stop_route", "Third", {"operator": "MTR"})

        self.db.reorder_bookmarks(gid, [b3["id"], b1["id"], b2["id"]])
        updated = [g for g in self.db.list_bookmark_groups() if g["id"] == gid][0]["bookmarks"]
        self.assertEqual([b["title"] for b in updated], ["Third", "First", "Second"])


if __name__ == "__main__":
    unittest.main()
