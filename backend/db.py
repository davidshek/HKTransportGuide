"""SQLite database repository for stops, routes, route_stops, sync status, and bookmarks."""

from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import threading
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .config import DB_PATH, DEFAULT_BOOKMARK_GROUPS
from .geo import bounding_box, haversine_m


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class Database:
    """Thread-safe SQLite repository using WAL mode."""

    def __init__(self, db_path: Path = DB_PATH):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._write_lock = threading.RLock()
        self._init_schema()

    def connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=30.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    def _init_schema(self) -> None:
        with self._write_lock:
            conn = self.connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS stops (
                        operator TEXT NOT NULL,
                        stop_id TEXT NOT NULL,
                        name_tc TEXT NOT NULL,
                        name_en TEXT NOT NULL,
                        lat REAL,
                        lng REAL,
                        extra_json TEXT NOT NULL DEFAULT '{}',
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (operator, stop_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_stops_coords
                        ON stops (lat, lng);
                    CREATE INDEX IF NOT EXISTS idx_stops_op_coords
                        ON stops (operator, lat, lng);
                    CREATE INDEX IF NOT EXISTS idx_stops_name_tc
                        ON stops (name_tc);
                    CREATE INDEX IF NOT EXISTS idx_stops_name_en
                        ON stops (name_en);

                    CREATE TABLE IF NOT EXISTS routes (
                        operator TEXT NOT NULL,
                        route_key TEXT NOT NULL,
                        route_code TEXT NOT NULL,
                        direction TEXT NOT NULL,
                        service_type TEXT NOT NULL DEFAULT '1',
                        orig_tc TEXT NOT NULL DEFAULT '',
                        orig_en TEXT NOT NULL DEFAULT '',
                        dest_tc TEXT NOT NULL DEFAULT '',
                        dest_en TEXT NOT NULL DEFAULT '',
                        extra_json TEXT NOT NULL DEFAULT '{}',
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (operator, route_key)
                    );
                    CREATE INDEX IF NOT EXISTS idx_routes_code
                        ON routes (route_code);
                    CREATE INDEX IF NOT EXISTS idx_routes_op_code
                        ON routes (operator, route_code);

                    CREATE TABLE IF NOT EXISTS route_stops (
                        operator TEXT NOT NULL,
                        route_key TEXT NOT NULL,
                        seq INTEGER NOT NULL,
                        stop_id TEXT NOT NULL,
                        PRIMARY KEY (operator, route_key, seq)
                    );
                    CREATE INDEX IF NOT EXISTS idx_route_stops_stop
                        ON route_stops (operator, stop_id);

                    CREATE TABLE IF NOT EXISTS sync_meta (
                        operator TEXT PRIMARY KEY,
                        status TEXT NOT NULL DEFAULT 'idle',
                        synced_count INTEGER NOT NULL DEFAULT 0,
                        total_count INTEGER NOT NULL DEFAULT 0,
                        last_error TEXT NOT NULL DEFAULT '',
                        updated_at TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS bookmark_groups (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        icon TEXT NOT NULL DEFAULT 'star',
                        sort_order INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS bookmarks (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        group_id INTEGER NOT NULL,
                        kind TEXT NOT NULL CHECK(kind IN ('stop_route', 'transfer')),
                        title TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        sort_order INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL,
                        FOREIGN KEY (group_id) REFERENCES bookmark_groups(id) ON DELETE CASCADE
                    );
                    CREATE INDEX IF NOT EXISTS idx_bookmarks_group
                        ON bookmarks (group_id, sort_order);

                    CREATE TABLE IF NOT EXISTS route_timetables (
                        operator TEXT NOT NULL,
                        route_code TEXT NOT NULL,
                        direction TEXT NOT NULL,
                        gtfs_route_id TEXT NOT NULL DEFAULT '',
                        full_fare REAL,
                        schedule_json TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (operator, route_code, direction, gtfs_route_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_timetables_lookup
                        ON route_timetables (operator, route_code, direction);
                    """
                )
                # Seed default bookmark groups if empty
                cur = conn.execute("SELECT COUNT(*) AS cnt FROM bookmark_groups")
                if cur.fetchone()["cnt"] == 0:
                    now = utc_now_iso()
                    conn.executemany(
                        "INSERT INTO bookmark_groups (name, icon, sort_order, created_at) VALUES (?, ?, ?, ?)",
                        [(name, icon, order, now) for name, icon, order in DEFAULT_BOOKMARK_GROUPS],
                    )
                conn.commit()
            finally:
                conn.close()

    # ---------- Sync metadata ----------
    def update_sync_meta(
        self,
        operator: str,
        status: str,
        synced_count: int = 0,
        total_count: int = 0,
        last_error: str = "",
    ) -> None:
        with self._write_lock:
            conn = self.connect()
            try:
                conn.execute(
                    """
                    INSERT INTO sync_meta (operator, status, synced_count, total_count, last_error, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(operator) DO UPDATE SET
                        status=excluded.status,
                        synced_count=excluded.synced_count,
                        total_count=excluded.total_count,
                        last_error=excluded.last_error,
                        updated_at=excluded.updated_at
                    """,
                    (operator, status, synced_count, total_count, last_error, utc_now_iso()),
                )
                conn.commit()
            finally:
                conn.close()

    def get_sync_status(self) -> Dict[str, Any]:
        conn = self.connect()
        try:
            rows = conn.execute("SELECT * FROM sync_meta ORDER BY operator").fetchall()
            counts_stops = {
                r["operator"]: r["cnt"]
                for r in conn.execute("SELECT operator, COUNT(*) AS cnt FROM stops GROUP BY operator").fetchall()
            }
            counts_routes = {
                r["operator"]: r["cnt"]
                for r in conn.execute("SELECT operator, COUNT(*) AS cnt FROM routes GROUP BY operator").fetchall()
            }
            counts_rs = {
                r["operator"]: r["cnt"]
                for r in conn.execute("SELECT operator, COUNT(*) AS cnt FROM route_stops GROUP BY operator").fetchall()
            }
            operators = {}
            for r in rows:
                op = r["operator"]
                operators[op] = {
                    "status": r["status"],
                    "synced_count": r["synced_count"],
                    "total_count": r["total_count"],
                    "last_error": r["last_error"],
                    "updated_at": r["updated_at"],
                    "stops_count": counts_stops.get(op, 0),
                    "routes_count": counts_routes.get(op, 0),
                    "route_stops_count": counts_rs.get(op, 0),
                }
            return {"operators": operators}
        finally:
            conn.close()

    # ---------- Bulk upsert for transit entities ----------
    def upsert_stops(self, rows: Sequence[Tuple[str, str, str, str, Optional[float], Optional[float], str]]) -> None:
        if not rows:
            return
        now = utc_now_iso()
        with self._write_lock:
            conn = self.connect()
            try:
                conn.executemany(
                    """
                    INSERT INTO stops (operator, stop_id, name_tc, name_en, lat, lng, extra_json, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(operator, stop_id) DO UPDATE SET
                        name_tc=CASE WHEN excluded.name_tc != '' THEN excluded.name_tc ELSE stops.name_tc END,
                        name_en=CASE WHEN excluded.name_en != '' THEN excluded.name_en ELSE stops.name_en END,
                        lat=COALESCE(excluded.lat, stops.lat),
                        lng=COALESCE(excluded.lng, stops.lng),
                        extra_json=CASE WHEN excluded.extra_json != '{}' THEN excluded.extra_json ELSE stops.extra_json END,
                        updated_at=excluded.updated_at
                    """,
                    [(*r, now) for r in rows],
                )
                conn.commit()
            finally:
                conn.close()

    def upsert_routes(
        self,
        rows: Sequence[Tuple[str, str, str, str, str, str, str, str, str, str]],
    ) -> None:
        if not rows:
            return
        now = utc_now_iso()
        with self._write_lock:
            conn = self.connect()
            try:
                conn.executemany(
                    """
                    INSERT INTO routes (
                        operator, route_key, route_code, direction, service_type,
                        orig_tc, orig_en, dest_tc, dest_en, extra_json, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(operator, route_key) DO UPDATE SET
                        route_code=excluded.route_code,
                        direction=excluded.direction,
                        service_type=excluded.service_type,
                        orig_tc=excluded.orig_tc,
                        orig_en=excluded.orig_en,
                        dest_tc=excluded.dest_tc,
                        dest_en=excluded.dest_en,
                        extra_json=excluded.extra_json,
                        updated_at=excluded.updated_at
                    """,
                    [(*r, now) for r in rows],
                )
                conn.commit()
            finally:
                conn.close()

    def replace_operator_route_stops(self, operator: str, rows: Sequence[Tuple[str, str, int, str]]) -> None:
        with self._write_lock:
            conn = self.connect()
            try:
                conn.execute("DELETE FROM route_stops WHERE operator = ?", (operator,))
                if rows:
                    conn.executemany(
                        "INSERT OR REPLACE INTO route_stops (operator, route_key, seq, stop_id) VALUES (?, ?, ?, ?)",
                        rows,
                    )
                conn.commit()
            finally:
                conn.close()

    def replace_route_stops(self, operator: str, route_key: str, stops_seq: Sequence[Tuple[int, str]]) -> None:
        with self._write_lock:
            conn = self.connect()
            try:
                conn.execute(
                    "DELETE FROM route_stops WHERE operator = ? AND route_key = ?",
                    (operator, route_key),
                )
                if stops_seq:
                    conn.executemany(
                        "INSERT OR REPLACE INTO route_stops (operator, route_key, seq, stop_id) VALUES (?, ?, ?, ?)",
                        [(operator, route_key, seq, sid) for seq, sid in stops_seq],
                    )
                conn.commit()
            finally:
                conn.close()

    # ---------- Route Timetables (Official TD GTFS) ----------
    def replace_route_timetables(
        self, rows: Sequence[Tuple[str, str, str, str, Optional[float], str]]
    ) -> None:
        now = utc_now_iso()
        with self._write_lock:
            conn = self.connect()
            try:
                conn.execute("DELETE FROM route_timetables")
                if rows:
                    conn.executemany(
                        """
                        INSERT OR REPLACE INTO route_timetables
                            (operator, route_code, direction, gtfs_route_id, full_fare, schedule_json, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        [(*r, now) for r in rows],
                    )
                conn.commit()
            finally:
                conn.close()

    def count_timetables(self) -> int:
        conn = self.connect()
        try:
            return conn.execute("SELECT COUNT(*) FROM route_timetables").fetchone()[0]
        finally:
            conn.close()

    def get_route_timetable(
        self,
        operator: str,
        route_code: str,
        direction: str,
        gtfs_route_id: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        op = operator.upper()
        rc = str(route_code).strip()
        d = str(direction).strip().upper()
        conn = self.connect()
        try:
            row = None
            if gtfs_route_id:
                row = conn.execute(
                    """
                    SELECT * FROM route_timetables
                    WHERE operator = ? AND gtfs_route_id = ? AND direction = ?
                    LIMIT 1
                    """,
                    (op, str(gtfs_route_id), d),
                ).fetchone()
            if row is None:
                row = conn.execute(
                    """
                    SELECT * FROM route_timetables
                    WHERE operator = ? AND UPPER(route_code) = UPPER(?) AND direction = ?
                    LIMIT 1
                    """,
                    (op, rc, d),
                ).fetchone()
            if row is None:
                # Fallback to outbound ('O'/'1') for circular routes where inbound may not exist separately
                row = conn.execute(
                    """
                    SELECT * FROM route_timetables
                    WHERE operator = ? AND UPPER(route_code) = UPPER(?)
                    LIMIT 1
                    """,
                    (op, rc),
                ).fetchone()
            if not row:
                return None
            return {
                "operator": row["operator"],
                "route_code": row["route_code"],
                "direction": row["direction"],
                "gtfs_route_id": row["gtfs_route_id"],
                "full_fare": row["full_fare"],
                "schedule": json.loads(row["schedule_json"] or "{}"),
                "source": "HKSAR Transport Department GTFS (static.data.gov.hk/td/pt-headway-en/gtfs.zip)",
            }
        finally:
            conn.close()

    # ---------- Queries ----------
    def count_operator_records(self, operator: str) -> Dict[str, int]:
        conn = self.connect()
        try:
            stops = conn.execute("SELECT COUNT(*) FROM stops WHERE operator = ?", (operator,)).fetchone()[0]
            routes = conn.execute("SELECT COUNT(*) FROM routes WHERE operator = ?", (operator,)).fetchone()[0]
            rs = conn.execute("SELECT COUNT(*) FROM route_stops WHERE operator = ?", (operator,)).fetchone()[0]
            return {"stops": stops, "routes": routes, "route_stops": rs}
        finally:
            conn.close()

    def get_stop(self, operator: str, stop_id: str) -> Optional[Dict[str, Any]]:
        conn = self.connect()
        try:
            r = conn.execute(
                "SELECT * FROM stops WHERE operator = ? AND stop_id = ?",
                (operator, stop_id),
            ).fetchone()
            return self._row_to_stop(r) if r else None
        finally:
            conn.close()

    def get_route(self, operator: str, route_key: str) -> Optional[Dict[str, Any]]:
        conn = self.connect()
        try:
            r = conn.execute(
                "SELECT * FROM routes WHERE operator = ? AND route_key = ?",
                (operator, route_key),
            ).fetchone()
            return self._row_to_route(r) if r else None
        finally:
            conn.close()

    def get_routes_for_operator(self, operator: str) -> List[Dict[str, Any]]:
        conn = self.connect()
        try:
            rows = conn.execute(
                "SELECT * FROM routes WHERE operator = ? ORDER BY route_code, direction",
                (operator,),
            ).fetchall()
            return [self._row_to_route(r) for r in rows]
        finally:
            conn.close()

    def get_routes_by_code(self, operator: str, route_code: str) -> List[Dict[str, Any]]:
        conn = self.connect()
        try:
            rows = conn.execute(
                "SELECT * FROM routes WHERE operator = ? AND UPPER(route_code) = UPPER(?)",
                (operator, route_code),
            ).fetchall()
            return [self._row_to_route(r) for r in rows]
        finally:
            conn.close()

    def get_route_stops(self, operator: str, route_key: str) -> List[Dict[str, Any]]:
        conn = self.connect()
        try:
            rows = conn.execute(
                """
                SELECT rs.seq, rs.stop_id, s.name_tc, s.name_en, s.lat, s.lng, s.extra_json
                FROM route_stops rs
                LEFT JOIN stops s ON s.operator = rs.operator AND s.stop_id = rs.stop_id
                WHERE rs.operator = ? AND rs.route_key = ?
                ORDER BY rs.seq ASC
                """,
                (operator, route_key),
            ).fetchall()
            result = []
            for r in rows:
                result.append(
                    {
                        "operator": operator,
                        "route_key": route_key,
                        "seq": r["seq"],
                        "stop_id": r["stop_id"],
                        "name_tc": r["name_tc"] or r["stop_id"],
                        "name_en": r["name_en"] or r["stop_id"],
                        "lat": r["lat"],
                        "lng": r["lng"],
                        "extra": json.loads(r["extra_json"] or "{}"),
                    }
                )
            return result
        finally:
            conn.close()

    def get_routes_at_stop(self, operator: str, stop_id: str) -> List[Dict[str, Any]]:
        conn = self.connect()
        try:
            rows = conn.execute(
                """
                SELECT r.*, rs.seq
                FROM route_stops rs
                JOIN routes r ON r.operator = rs.operator AND r.route_key = rs.route_key
                WHERE rs.operator = ? AND rs.stop_id = ?
                ORDER BY r.route_code, r.direction
                """,
                (operator, stop_id),
            ).fetchall()
            out = []
            for r in rows:
                item = self._row_to_route(r)
                item["seq"] = r["seq"]
                out.append(item)
            return out
        finally:
            conn.close()

    def find_nearby_stops(
        self,
        lat: float,
        lng: float,
        radius_m: float = 400.0,
        operators: Optional[Sequence[str]] = None,
        limit: int = 40,
    ) -> List[Dict[str, Any]]:
        min_lat, max_lat, min_lng, max_lng = bounding_box(lat, lng, radius_m)
        conn = self.connect()
        try:
            params: List[Any] = [min_lat, max_lat, min_lng, max_lng]
            op_clause = ""
            if operators:
                placeholders = ",".join("?" for _ in operators)
                op_clause = f" AND operator IN ({placeholders})"
                params.extend(operators)
            rows = conn.execute(
                f"""
                SELECT * FROM stops
                WHERE lat IS NOT NULL AND lng IS NOT NULL
                  AND lat BETWEEN ? AND ?
                  AND lng BETWEEN ? AND ?
                  {op_clause}
                """,
                params,
            ).fetchall()

            candidates = []
            for r in rows:
                dist = haversine_m(lat, lng, r["lat"], r["lng"])
                if dist <= radius_m:
                    stop = self._row_to_stop(r)
                    stop["distance_m"] = int(round(dist))
                    candidates.append(stop)
            candidates.sort(key=lambda s: s["distance_m"])
            return candidates[:limit]
        finally:
            conn.close()

    def search_routes_and_stops(
        self,
        query: str,
        operators: Optional[Sequence[str]] = None,
        route_limit: int = 40,
        stop_limit: int = 20,
    ) -> Dict[str, List[Dict[str, Any]]]:
        q = query.strip()
        if not q:
            return {"routes": [], "stops": []}
        q_upper = q.upper()
        like_q = f"%{q}%"
        prefix_q = f"{q_upper}%"

        conn = self.connect()
        try:
            op_clause = ""
            op_params: List[Any] = []
            if operators:
                placeholders = ",".join("?" for _ in operators)
                op_clause = f" AND operator IN ({placeholders})"
                op_params.extend(operators)

            route_rows = conn.execute(
                f"""
                SELECT * FROM routes
                WHERE (
                    UPPER(route_code) = ?
                    OR UPPER(route_code) LIKE ?
                    OR orig_tc LIKE ?
                    OR orig_en LIKE ?
                    OR dest_tc LIKE ?
                    OR dest_en LIKE ?
                ) {op_clause}
                ORDER BY
                    CASE
                        WHEN UPPER(route_code) = ? THEN 0
                        WHEN UPPER(route_code) LIKE ? THEN 1
                        ELSE 2
                    END,
                    LENGTH(route_code),
                    route_code,
                    operator,
                    direction
                LIMIT ?
                """,
                [q_upper, prefix_q, like_q, like_q, like_q, like_q, *op_params, q_upper, prefix_q, route_limit],
            ).fetchall()

            stop_rows = conn.execute(
                f"""
                SELECT * FROM stops
                WHERE (name_tc LIKE ? OR name_en LIKE ?) {op_clause}
                ORDER BY
                    CASE WHEN name_tc = ? OR UPPER(name_en) = ? THEN 0 ELSE 1 END,
                    operator,
                    name_tc
                LIMIT ?
                """,
                [like_q, like_q, *op_params, q, q_upper, stop_limit],
            ).fetchall()

            return {
                "routes": [self._row_to_route(r) for r in route_rows],
                "stops": [self._row_to_stop(r) for r in stop_rows],
            }
        finally:
            conn.close()

    def get_missing_coord_stop_ids(self, operator: str, limit: int = 200) -> List[str]:
        conn = self.connect()
        try:
            rows = conn.execute(
                "SELECT stop_id FROM stops WHERE operator = ? AND (lat IS NULL OR lng IS NULL) LIMIT ?",
                (operator, limit),
            ).fetchall()
            return [r["stop_id"] for r in rows]
        finally:
            conn.close()

    def get_unindexed_routes(self, operator: str, limit: int = 50) -> List[Dict[str, Any]]:
        conn = self.connect()
        try:
            rows = conn.execute(
                """
                SELECT r.* FROM routes r
                LEFT JOIN route_stops rs ON rs.operator = r.operator AND rs.route_key = r.route_key
                WHERE r.operator = ? AND rs.route_key IS NULL
                ORDER BY r.route_code
                LIMIT ?
                """,
                (operator, limit),
            ).fetchall()
            return [self._row_to_route(r) for r in rows]
        finally:
            conn.close()

    # ---------- Bookmark Groups & Bookmarks ----------
    def list_bookmark_groups(self) -> List[Dict[str, Any]]:
        conn = self.connect()
        try:
            groups = conn.execute(
                "SELECT * FROM bookmark_groups ORDER BY sort_order ASC, id ASC"
            ).fetchall()
            bookmarks = conn.execute(
                "SELECT * FROM bookmarks ORDER BY sort_order ASC, id ASC"
            ).fetchall()
            by_group: Dict[int, List[Dict[str, Any]]] = {}
            for b in bookmarks:
                by_group.setdefault(b["group_id"], []).append(self._row_to_bookmark(b))
            out = []
            for g in groups:
                out.append(
                    {
                        "id": g["id"],
                        "name": g["name"],
                        "icon": g["icon"],
                        "sort_order": g["sort_order"],
                        "created_at": g["created_at"],
                        "bookmarks": by_group.get(g["id"], []),
                    }
                )
            return out
        finally:
            conn.close()

    def create_bookmark_group(self, name: str, icon: str = "star") -> Dict[str, Any]:
        with self._write_lock:
            conn = self.connect()
            try:
                max_order = conn.execute("SELECT COALESCE(MAX(sort_order), -1) FROM bookmark_groups").fetchone()[0]
                now = utc_now_iso()
                cur = conn.execute(
                    "INSERT INTO bookmark_groups (name, icon, sort_order, created_at) VALUES (?, ?, ?, ?)",
                    (name.strip(), icon, max_order + 1, now),
                )
                conn.commit()
                gid = cur.lastrowid
                return {
                    "id": gid,
                    "name": name.strip(),
                    "icon": icon,
                    "sort_order": max_order + 1,
                    "created_at": now,
                    "bookmarks": [],
                }
            finally:
                conn.close()

    def update_bookmark_group(self, group_id: int, name: Optional[str] = None, icon: Optional[str] = None) -> bool:
        with self._write_lock:
            conn = self.connect()
            try:
                fields = []
                params: List[Any] = []
                if name is not None:
                    fields.append("name = ?")
                    params.append(name.strip())
                if icon is not None:
                    fields.append("icon = ?")
                    params.append(icon)
                if not fields:
                    return False
                params.append(group_id)
                cur = conn.execute(f"UPDATE bookmark_groups SET {', '.join(fields)} WHERE id = ?", params)
                conn.commit()
                return cur.rowcount > 0
            finally:
                conn.close()

    def delete_bookmark_group(self, group_id: int) -> bool:
        with self._write_lock:
            conn = self.connect()
            try:
                cur = conn.execute("DELETE FROM bookmark_groups WHERE id = ?", (group_id,))
                conn.commit()
                return cur.rowcount > 0
            finally:
                conn.close()

    def create_bookmark(
        self,
        group_id: int,
        kind: str,
        title: str,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        if kind not in ("stop_route", "transfer"):
            raise ValueError("Invalid bookmark kind")
        with self._write_lock:
            conn = self.connect()
            try:
                # Fallback to first group if group_id not found
                row = conn.execute("SELECT id FROM bookmark_groups WHERE id = ?", (group_id,)).fetchone()
                if not row:
                    first = conn.execute("SELECT id FROM bookmark_groups ORDER BY sort_order, id LIMIT 1").fetchone()
                    if not first:
                        raise ValueError("No bookmark groups exist")
                    group_id = first["id"]
                max_order = conn.execute(
                    "SELECT COALESCE(MAX(sort_order), -1) FROM bookmarks WHERE group_id = ?",
                    (group_id,),
                ).fetchone()[0]
                now = utc_now_iso()
                cur = conn.execute(
                    """
                    INSERT INTO bookmarks (group_id, kind, title, payload_json, sort_order, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (group_id, kind, title.strip(), json.dumps(payload, ensure_ascii=False), max_order + 1, now),
                )
                conn.commit()
                bid = cur.lastrowid
                return {
                    "id": bid,
                    "group_id": group_id,
                    "kind": kind,
                    "title": title.strip(),
                    "payload": payload,
                    "sort_order": max_order + 1,
                    "created_at": now,
                }
            finally:
                conn.close()

    def update_bookmark(
        self,
        bookmark_id: int,
        group_id: Optional[int] = None,
        title: Optional[str] = None,
        payload: Optional[Dict[str, Any]] = None,
        sort_order: Optional[int] = None,
    ) -> bool:
        with self._write_lock:
            conn = self.connect()
            try:
                fields = []
                params: List[Any] = []
                if group_id is not None:
                    fields.append("group_id = ?")
                    params.append(group_id)
                if title is not None:
                    fields.append("title = ?")
                    params.append(title.strip())
                if payload is not None:
                    fields.append("payload_json = ?")
                    params.append(json.dumps(payload, ensure_ascii=False))
                if sort_order is not None:
                    fields.append("sort_order = ?")
                    params.append(sort_order)
                if not fields:
                    return False
                params.append(bookmark_id)
                cur = conn.execute(f"UPDATE bookmarks SET {', '.join(fields)} WHERE id = ?", params)
                conn.commit()
                return cur.rowcount > 0
            finally:
                conn.close()

    def reorder_bookmarks(self, group_id: int, bookmark_ids: Sequence[int]) -> bool:
        with self._write_lock:
            conn = self.connect()
            try:
                for order_idx, bid in enumerate(bookmark_ids):
                    conn.execute(
                        "UPDATE bookmarks SET sort_order = ? WHERE id = ? AND group_id = ?",
                        (order_idx, int(bid), int(group_id)),
                    )
                conn.commit()
                return True
            finally:
                conn.close()

    def delete_bookmark(self, bookmark_id: int) -> bool:
        with self._write_lock:
            conn = self.connect()
            try:
                cur = conn.execute("DELETE FROM bookmarks WHERE id = ?", (bookmark_id,))
                conn.commit()
                return cur.rowcount > 0
            finally:
                conn.close()

    def export_bookmarks(self) -> Dict[str, Any]:
        return {
            "version": 1,
            "exported_at": utc_now_iso(),
            "groups": self.list_bookmark_groups(),
        }

    def import_bookmarks(self, data: Dict[str, Any], replace: bool = False) -> Dict[str, int]:
        groups = data.get("groups")
        if not isinstance(groups, list):
            raise ValueError("Invalid bookmark export payload: missing 'groups' list")

        imported_groups = 0
        imported_bookmarks = 0
        with self._write_lock:
            conn = self.connect()
            try:
                if replace:
                    conn.execute("DELETE FROM bookmarks")
                    conn.execute("DELETE FROM bookmark_groups")

                existing_by_name = {
                    r["name"]: r["id"]
                    for r in conn.execute("SELECT id, name FROM bookmark_groups").fetchall()
                }
                now = utc_now_iso()
                for idx, g in enumerate(groups):
                    g_name = str(g.get("name", "")).strip() or f"分組 {idx + 1}"
                    g_icon = str(g.get("icon", "star"))
                    if g_name in existing_by_name and not replace:
                        gid = existing_by_name[g_name]
                    else:
                        cur = conn.execute(
                            "INSERT INTO bookmark_groups (name, icon, sort_order, created_at) VALUES (?, ?, ?, ?)",
                            (g_name, g_icon, idx, now),
                        )
                        gid = cur.lastrowid
                        existing_by_name[g_name] = gid
                        imported_groups += 1

                    for b_idx, b in enumerate(g.get("bookmarks", []) or []):
                        kind = b.get("kind")
                        if kind not in ("stop_route", "transfer"):
                            continue
                        title = str(b.get("title", "")).strip() or "未命名收藏"
                        payload = b.get("payload", {})
                        conn.execute(
                            """
                            INSERT INTO bookmarks (group_id, kind, title, payload_json, sort_order, created_at)
                            VALUES (?, ?, ?, ?, ?, ?)
                            """,
                            (gid, kind, title, json.dumps(payload, ensure_ascii=False), b_idx, now),
                        )
                        imported_bookmarks += 1
                conn.commit()
            finally:
                conn.close()
        return {"imported_groups": imported_groups, "imported_bookmarks": imported_bookmarks}

    # ---------- Row Mappers ----------
    @staticmethod
    def _row_to_stop(r: sqlite3.Row) -> Dict[str, Any]:
        return {
            "operator": r["operator"],
            "stop_id": r["stop_id"],
            "name_tc": r["name_tc"],
            "name_en": r["name_en"],
            "lat": r["lat"],
            "lng": r["lng"],
            "extra": json.loads(r["extra_json"] or "{}"),
        }

    @staticmethod
    def _row_to_route(r: sqlite3.Row) -> Dict[str, Any]:
        return {
            "operator": r["operator"],
            "route_key": r["route_key"],
            "route_code": r["route_code"],
            "direction": r["direction"],
            "service_type": r["service_type"],
            "orig_tc": r["orig_tc"],
            "orig_en": r["orig_en"],
            "dest_tc": r["dest_tc"],
            "dest_en": r["dest_en"],
            "extra": json.loads(r["extra_json"] or "{}"),
        }

    @staticmethod
    def _row_to_bookmark(r: sqlite3.Row) -> Dict[str, Any]:
        return {
            "id": r["id"],
            "group_id": r["group_id"],
            "kind": r["kind"],
            "title": r["title"],
            "payload": json.loads(r["payload_json"] or "{}"),
            "sort_order": r["sort_order"],
            "created_at": r["created_at"],
        }
