"""HTTP REST API and PWA static file server for HKTransportGuide."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import mimetypes
from pathlib import Path
import socketserver
from typing import Any, Dict, Optional
import urllib.parse

from .config import APP_VERSION, DB_PATH, FRONTEND_DIR, HOST, PORT
from .db import Database
from .providers import kmb as kmb_provider
from .providers import mtr_bus as mtr_bus_provider
from .providers.base import search_hk_places
from .services.eta_service import EtaService
from .services.nearby import get_nearby_stops_with_etas
from .services.sync_manager import SyncManager
from .services.transfer import evaluate_transfer, find_transfer_candidates

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("hktg.server")


class AppContext:
    def __init__(self, db_path: Path = DB_PATH, auto_sync: bool = True):
        self.db = Database(db_path=db_path)
        self.sync_manager = SyncManager(self.db)
        self.eta_service = EtaService(self.db)
        if auto_sync:
            self.sync_manager.start_background_sync(force=False)


class HKTGRequestHandler(BaseHTTPRequestHandler):
    ctx: AppContext  # injected on subclass
    frontend_dir: Path = FRONTEND_DIR

    def address_string(self) -> str:
        return self.client_address[0]

    def log_message(self, format: str, *args: Any) -> None:
        logger.debug("%s - %s", self.address_string(), format % args)

    def _send_json(self, payload: Any, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(raw)

    def _send_error_json(self, status: int, message: str) -> None:
        self._send_json({"error": message}, status=status)

    def _read_json_body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path.startswith("/api/"):
            self._handle_api_get(path, qs)
            return
        self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json_body()
        except Exception:
            self._send_error_json(400, "Invalid JSON request body")
            return

        try:
            if path == "/api/sync/trigger":
                force = bool(body.get("force", False))
                self.ctx.sync_manager.start_background_sync(force=force)
                self._send_json({"ok": True, "status": self.ctx.db.get_sync_status()})
                return

            if path == "/api/eta/batch":
                items = body.get("items") or []
                bypass = bool(body.get("refresh", False))
                results = []
                for it in items[:30]:
                    op = str(it.get("operator", "")).upper()
                    rk = str(it.get("route_key", ""))
                    sid = str(it.get("stop_id", ""))
                    if not op or not sid:
                        continue
                    etas = (
                        self.ctx.eta_service.get_route_stop_etas(op, rk, sid, bypass_cache=bypass)
                        if rk
                        else self.ctx.eta_service.get_stop_etas(op, sid, bypass_cache=bypass)
                    )
                    results.append({"operator": op, "route_key": rk, "stop_id": sid, "etas": etas})
                self._send_json({"results": results})
                return

            if path == "/api/transfers/candidates":
                legs = body.get("legs") or []
                max_walk = float(body.get("max_walk_m", 350.0))
                data = find_transfer_candidates(self.ctx.db, self.ctx.sync_manager, legs, max_walk_m=max_walk)
                self._send_json(data)
                return

            if path == "/api/transfers/evaluate":
                legs = body.get("legs") or []
                transfers = body.get("transfers") or []
                mode = str(body.get("mode", "before_boarding"))
                bypass = bool(body.get("refresh", False))
                data = evaluate_transfer(
                    self.ctx.db,
                    self.ctx.eta_service,
                    legs=legs,
                    transfers=transfers,
                    mode=mode,
                    bypass_cache=bypass,
                )
                self._send_json(data)
                return

            if path == "/api/bookmarks/groups":
                name = str(body.get("name", "")).strip()
                if not name:
                    self._send_error_json(400, "Group name is required")
                    return
                icon = str(body.get("icon", "star"))
                group = self.ctx.db.create_bookmark_group(name, icon)
                self._send_json(group, status=201)
                return

            if path == "/api/bookmarks":
                group_id = int(body.get("group_id", 0))
                kind = str(body.get("kind", ""))
                title = str(body.get("title", "")).strip()
                payload = body.get("payload") or {}
                if not title:
                    self._send_error_json(400, "Bookmark title is required")
                    return
                bm = self.ctx.db.create_bookmark(group_id, kind, title, payload)
                self._send_json(bm, status=201)
                return

            if path == "/api/bookmarks/import":
                replace = bool(body.get("replace", False))
                data = body.get("data", body)
                summary = self.ctx.db.import_bookmarks(data, replace=replace)
                self._send_json({"ok": True, **summary, "groups": self.ctx.db.list_bookmark_groups()})
                return

            parts = [p for p in path.split("/") if p]
            if len(parts) == 5 and parts[:3] == ["api", "bookmarks", "groups"] and parts[4] == "reorder":
                gid = int(parts[3])
                ids = body.get("bookmark_ids") or []
                self.ctx.db.reorder_bookmarks(gid, [int(x) for x in ids])
                self._send_json({"ok": True})
                return

            self._send_error_json(404, f"Unknown endpoint: {path}")
        except ValueError as exc:
            self._send_error_json(400, str(exc))
        except Exception as exc:
            logger.exception("POST %s failed", path)
            self._send_error_json(500, str(exc))

    def do_PATCH(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json_body()
        except Exception:
            self._send_error_json(400, "Invalid JSON request body")
            return

        parts = [p for p in path.split("/") if p]
        try:
            # /api/bookmarks/groups/<id>
            if len(parts) == 4 and parts[:3] == ["api", "bookmarks", "groups"]:
                gid = int(parts[3])
                ok = self.ctx.db.update_bookmark_group(gid, name=body.get("name"), icon=body.get("icon"))
                if not ok:
                    self._send_error_json(404, "Group not found")
                    return
                self._send_json({"ok": True})
                return

            # /api/bookmarks/<id>
            if len(parts) == 3 and parts[:2] == ["api", "bookmarks"]:
                bid = int(parts[2])
                ok = self.ctx.db.update_bookmark(
                    bid,
                    group_id=int(body["group_id"]) if "group_id" in body and body["group_id"] is not None else None,
                    title=body.get("title"),
                    payload=body.get("payload"),
                    sort_order=body.get("sort_order"),
                )
                if not ok:
                    self._send_error_json(404, "Bookmark not found")
                    return
                self._send_json({"ok": True})
                return

            self._send_error_json(404, f"Unknown endpoint: {path}")
        except ValueError as exc:
            self._send_error_json(400, str(exc))
        except Exception as exc:
            logger.exception("PATCH %s failed", path)
            self._send_error_json(500, str(exc))

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        parts = [p for p in parsed.path.split("/") if p]
        try:
            if len(parts) == 4 and parts[:3] == ["api", "bookmarks", "groups"]:
                gid = int(parts[3])
                ok = self.ctx.db.delete_bookmark_group(gid)
                if not ok:
                    self._send_error_json(404, "Group not found")
                    return
                self._send_json({"ok": True})
                return

            if len(parts) == 3 and parts[:2] == ["api", "bookmarks"]:
                bid = int(parts[2])
                ok = self.ctx.db.delete_bookmark(bid)
                if not ok:
                    self._send_error_json(404, "Bookmark not found")
                    return
                self._send_json({"ok": True})
                return

            self._send_error_json(404, f"Unknown endpoint: {parsed.path}")
        except ValueError as exc:
            self._send_error_json(400, str(exc))
        except Exception as exc:
            logger.exception("DELETE %s failed", parsed.path)
            self._send_error_json(500, str(exc))

    def _handle_api_get(self, path: str, qs: Dict[str, Any]) -> None:
        try:
            if path == "/api/health":
                self._send_json({"status": "ok", "sync": self.ctx.db.get_sync_status()})
                return

            if path == "/api/sync/status":
                st = self.ctx.db.get_sync_status()
                st["app_version"] = APP_VERSION
                self._send_json(st)
                return

            if path == "/api/places":
                q = (qs.get("q") or [""])[0]
                self._send_json({"places": search_hk_places(q, limit=8)})
                return

            if path == "/api/nearby/stops":
                lat = float((qs.get("lat") or ["22.3193"])[0])
                lng = float((qs.get("lng") or ["114.1694"])[0])
                radius = min(1500.0, max(50.0, float((qs.get("radius") or ["300"])[0])))
                limit = min(50, max(1, int((qs.get("limit") or ["24"])[0])))
                stops = self.ctx.db.find_nearby_stops(lat=lat, lng=lng, radius_m=radius, limit=limit)
                self._send_json({"stops": stops})
                return

            if path == "/api/nearby":
                lat = float((qs.get("lat") or ["22.3193"])[0])
                lng = float((qs.get("lng") or ["114.1694"])[0])
                radius = min(1500.0, max(100.0, float((qs.get("radius") or ["400"])[0])))
                ops_raw = (qs.get("operators") or [""])[0]
                ops = [o.strip().upper() for o in ops_raw.split(",") if o.strip()] or None
                refresh = (qs.get("refresh") or ["0"])[0] == "1"
                data = get_nearby_stops_with_etas(
                    self.ctx.db,
                    self.ctx.eta_service,
                    lat=lat,
                    lng=lng,
                    radius_m=radius,
                    operators=ops,
                    limit=22,
                    bypass_cache=refresh,
                )
                self._send_json(data)
                return

            if path == "/api/search":
                q = (qs.get("q") or [""])[0]
                ops_raw = (qs.get("operators") or [""])[0]
                ops = [o.strip().upper() for o in ops_raw.split(",") if o.strip()] or None
                data = self.ctx.db.search_routes_and_stops(q, operators=ops)
                self._send_json(data)
                return

            if path == "/api/bookmarks/groups":
                self._send_json({"groups": self.ctx.db.list_bookmark_groups()})
                return

            if path == "/api/bookmarks/export":
                self._send_json(self.ctx.db.export_bookmarks())
                return

            # /api/routes/<operator>/<route_key>/stops
            parts = [urllib.parse.unquote(p) for p in path.split("/") if p]
            if len(parts) == 5 and parts[0] == "api" and parts[1] == "routes" and parts[4] == "stops":
                op = parts[2].upper()
                rk = parts[3]
                res = self.ctx.sync_manager.ensure_route_stops(op, rk)
                if not res["route"]:
                    self._send_error_json(404, "Route not found")
                    return
                self._send_json(res)
                return

            # /api/routes/<operator>/<route_key>/timetable
            if len(parts) == 5 and parts[0] == "api" and parts[1] == "routes" and parts[4] == "timetable":
                op = parts[2].upper()
                rk = parts[3]
                route = self.ctx.db.get_route(op, rk)
                if not route:
                    self._send_error_json(404, "Route not found")
                    return
                gtfs_rid = str(route["extra"].get("route_id") or "") or None
                tt = self.ctx.db.get_route_timetable(op, route["route_code"], route["direction"], gtfs_route_id=gtfs_rid)
                self._send_json({"operator": op, "route_key": rk, "timetable": tt})
                return

            # /api/routes/<operator>/<route_key>/etas (all stops live ETA along a route)
            if len(parts) == 5 and parts[0] == "api" and parts[1] == "routes" and parts[4] == "etas":
                op = parts[2].upper()
                rk = parts[3]
                refresh = (qs.get("refresh") or ["0"])[0] == "1"
                res = self.ctx.sync_manager.ensure_route_stops(op, rk)
                route = res["route"]
                stops = res["stops"]
                if not route:
                    self._send_error_json(404, "Route not found")
                    return
                by_stop: Dict[str, Any] = {}
                if op == "KMB":
                    by_seq = kmb_provider.get_route_all_etas(route["route_code"], route["direction"], route["service_type"])
                    for s in stops:
                        by_stop[s["stop_id"]] = by_seq.get(s["seq"], [])[:3]
                elif op == "MTR_BUS":
                    all_etas = mtr_bus_provider.get_route_stop_etas(
                        route["route_code"],
                        stop_id="",
                        direction=route["direction"],
                        route_key=rk,
                        dest_tc=route["dest_tc"],
                        dest_en=route["dest_en"],
                    )
                    for e in all_etas:
                        by_stop.setdefault(e["stop_id"], []).append(e)
                else:
                    with ThreadPoolExecutor(max_workers=8) as pool:
                        futs = {
                            pool.submit(self.ctx.eta_service.get_route_stop_etas, op, res["route_key"], s["stop_id"], refresh): s["stop_id"]
                            for s in stops[:45]
                        }
                        for fut in as_completed(futs):
                            sid = futs[fut]
                            try:
                                by_stop[sid] = fut.result()[:3]
                            except Exception:
                                by_stop[sid] = []
                self._send_json({"operator": op, "route_key": res["route_key"], "by_stop": by_stop})
                return

            # /api/stops/<operator>/<stop_id>
            if len(parts) == 4 and parts[:2] == ["api", "stops"]:
                op = parts[2].upper()
                sid = parts[3]
                stop = self.ctx.db.get_stop(op, sid)
                if not stop:
                    self._send_error_json(404, "Stop not found")
                    return
                self._send_json({"stop": stop})
                return

            # /api/eta/stop/<operator>/<stop_id>
            if len(parts) == 5 and parts[:3] == ["api", "eta", "stop"]:
                op = parts[3].upper()
                sid = parts[4]
                refresh = (qs.get("refresh") or ["0"])[0] == "1"
                stop = self.ctx.db.get_stop(op, sid)
                etas = self.ctx.eta_service.get_stop_etas(op, sid, bypass_cache=refresh)
                self._send_json({"stop": stop, "etas": etas})
                return

            # /api/eta/route-stop/<operator>/<route_key>/<stop_id>
            if len(parts) == 6 and parts[:3] == ["api", "eta", "route-stop"]:
                op = parts[3].upper()
                rk = parts[4]
                sid = parts[5]
                refresh = (qs.get("refresh") or ["0"])[0] == "1"
                etas = self.ctx.eta_service.get_route_stop_etas(op, rk, sid, bypass_cache=refresh)
                self._send_json({"operator": op, "route_key": rk, "stop_id": sid, "etas": etas})
                return

            self._send_error_json(404, f"Unknown endpoint: {path}")
        except ValueError as exc:
            self._send_error_json(400, str(exc))
        except Exception as exc:
            logger.exception("GET %s failed", path)
            self._send_error_json(500, str(exc))

    def _serve_static(self, url_path: str) -> None:
        rel = url_path.lstrip("/") or "index.html"
        target = (self.frontend_dir / rel).resolve()
        root = self.frontend_dir.resolve()
        if not str(target).startswith(str(root)):
            self._send_error_json(403, "Forbidden")
            return
        if not target.exists() or target.is_dir():
            target = root / "index.html"
        if not target.exists():
            self._send_error_json(404, "Frontend not built")
            return
        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix == ".js":
            ctype = "application/javascript; charset=utf-8"
        elif target.suffix == ".css":
            ctype = "text/css; charset=utf-8"
        elif target.suffix == ".json":
            ctype = "application/json; charset=utf-8"
        elif target.suffix == ".svg":
            ctype = "image/svg+xml"
        raw = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(len(raw)))
        if target.name in ("index.html", "sw.js"):
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(raw)


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True

    def server_bind(self) -> None:
        # Skip socket.getfqdn() which can stall ~30s on macOS
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def create_server(host: str = HOST, port: int = PORT, db_path: Path = DB_PATH, auto_sync: bool = True) -> ThreadingHTTPServer:
    ctx = AppContext(db_path=db_path, auto_sync=auto_sync)

    class BoundHandler(HKTGRequestHandler):
        pass

    BoundHandler.ctx = ctx
    BoundHandler.frontend_dir = FRONTEND_DIR
    server = ReusableThreadingHTTPServer((host, port), BoundHandler)
    server.ctx = ctx  # type: ignore[attr-defined]
    return server


def main() -> None:
    server = create_server()
    logger.info("HKTransportGuide running at http://localhost:%s (LAN: http://%s:%s)", PORT, HOST, PORT)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        logger.info("Shutting down server...")
    finally:
        server.ctx.sync_manager.stop()  # type: ignore[attr-defined]
        server.server_close()


if __name__ == "__main__":
    main()
