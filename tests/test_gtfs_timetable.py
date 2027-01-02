"""Unit tests for official TD GTFS timetable & fare parsing and headway lookup."""

from datetime import datetime
import io
import json
import unittest
import zipfile

from backend.providers.base import HK_TZ
from backend.providers.gtfs_timetable import lookup_schedule_headway, parse_gtfs_bytes


def _make_sample_gtfs_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(
            "calendar.txt",
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "100,1,1,1,1,1,0,0,20200101,20991231\n"
            "200,0,0,0,0,0,0,1,20200101,20991231\n",
        )
        zf.writestr(
            "routes.txt",
            "route_id,agency_id,route_short_name,route_long_name,route_type,route_url\n"
            "8791,KMB,98,TSEUNG KWAN O INDUSTRIAL ESTATE - NGAU TAU KOK STATION (CIRCULAR),3,\n"
            "2007997,GMB,98,TSUEN WAN - KWAI SHING NORTH,3,\n",
        )
        zf.writestr(
            "trips.txt",
            "route_id,service_id,trip_id\n"
            "8791,100,8791-1-100-0600\n"
            "8791,100,8791-1-100-1000\n"
            "8791,200,8791-1-200-0700\n"
            "2007997,100,2007997-1-100-0630\n",
        )
        zf.writestr(
            "frequencies.txt",
            "trip_id,start_time,end_time,headway_secs\n"
            "8791-1-100-0600,06:00:00,10:00:00,720\n"
            "8791-1-100-1000,10:00:00,23:30:00,1200\n"
            "8791-1-200-0700,07:00:00,23:00:00,1500\n"
            "2007997-1-100-0630,06:30:00,22:30:00,600\n",
        )
        zf.writestr(
            "fare_attributes.txt",
            "fare_id,price,currency_type,payment_method,transfers,agency_id\n"
            "8791-1-1-10,7.5,HKD,0,0,KMB\n"
            "8791-1-5-10,5.2,HKD,0,0,KMB\n"
            "2007997-1-1-8,6.0,HKD,0,0,GMB\n",
        )
        zf.writestr(
            "fare_rules.txt",
            "fare_id,route_id,origin_id,destination_id\n"
            "8791-1-1-10,8791,1,10\n"
            "8791-1-5-10,8791,5,10\n"
            "2007997-1-1-8,2007997,1,8\n",
        )
    return buf.getvalue()


class TestGtfsTimetable(unittest.TestCase):
    def test_parse_gtfs_extracts_fares_first_last_and_headways(self):
        rows = parse_gtfs_bytes(_make_sample_gtfs_zip())
        kmb_row = next(r for r in rows if r[0] == "KMB" and r[1] == "98" and r[2] == "O")
        self.assertEqual(kmb_row[4], 7.5)
        sched = json.loads(kmb_row[5])
        self.assertEqual(sched["weekday"]["first"], "06:00")
        self.assertEqual(sched["weekday"]["last"], "23:30")
        self.assertEqual(sched["holiday"]["first"], "07:00")

        tt = {"schedule": sched}
        # Friday 12:30 -> 20 min headway
        info_mid = lookup_schedule_headway(tt, datetime(2026, 12, 25, 12, 30, tzinfo=HK_TZ))
        self.assertEqual(info_mid["headway_min"], 20)
        self.assertFalse(info_mid["after_last_bus"])

        # Friday 23:55 -> after last bus (23:30 + 15m tolerance)
        info_late = lookup_schedule_headway(tt, datetime(2026, 12, 25, 23, 55, tzinfo=HK_TZ))
        self.assertTrue(info_late["after_last_bus"])
        self.assertEqual(info_late["last_bus"], "23:30")

        # GMB preserves exact gtfs_route_id
        gmb_row = next(r for r in rows if r[0] == "GMB" and r[3] == "2007997")
        self.assertEqual(gmb_row[2], "1")
        self.assertEqual(gmb_row[4], 6.0)

    def test_before_first_bus_vs_after_last_bus(self):
        tt = {
            "schedule": {
                "saturday": {
                    "first": "10:30",
                    "last": "19:00",
                    "periods": [{"start": "10:30", "end": "19:00", "min_hw": 30, "max_hw": 30}],
                    "departures": [],
                }
            }
        }
        # Saturday 08:45 HKT -> before first bus (NOT after last bus!)
        sat_morning = datetime(2027, 1, 2, 8, 45, tzinfo=HK_TZ)
        info_morning = lookup_schedule_headway(tt, sat_morning)
        self.assertTrue(info_morning["before_first_bus"])
        self.assertFalse(info_morning["after_last_bus"])
        self.assertEqual(info_morning["first_bus"], "10:30")

        # Post-midnight 01:30 HKT -> after last bus
        late_night = datetime(2027, 1, 2, 1, 30, tzinfo=HK_TZ)
        info_night = lookup_schedule_headway(tt, late_night)
        self.assertTrue(info_night["after_last_bus"])
        self.assertFalse(info_night["before_first_bus"])


if __name__ == "__main__":
    unittest.main()
