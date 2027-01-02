/**
 * Pure-browser static engine for GitHub Pages mode.
 * Loads compact per-operator static JSON catalogs from ./static-data/ and queries
 * all 7 CORS-enabled HKSAR official APIs directly from the browser.
 */

const OPS = ["KMB", "CTB", "MTR", "GMB", "LRT", "MTR_BUS"];
const ETA_CACHE_TTL_MS = 15000;
const BM_STORAGE_KEY = "hktg_static_bookmarks_v1";

const MTR_LINES = {
  AEL: { tc: "機場快綫", en: "Airport Express", color: "#007078" },
  TCL: { tc: "東涌綫", en: "Tung Chung Line", color: "#F38B00" },
  TML: { tc: "屯馬綫", en: "Tuen Ma Line", color: "#9A3B26" },
  TKL: { tc: "將軍澳綫", en: "Tseung Kwan O Line", color: "#6B208B" },
  EAL: { tc: "東鐵綫", en: "East Rail Line", color: "#5EB6E4" },
  SIL: { tc: "南港島綫", en: "South Island Line", color: "#B5BD00" },
  TWL: { tc: "荃灣綫", en: "Tsuen Wan Line", color: "#E60012" },
  ISL: { tc: "港島綫", en: "Island Line", color: "#0075C2" },
  KTL: { tc: "觀塘綫", en: "Kwun Tong Line", color: "#00AB4E" },
  DRL: { tc: "迪士尼綫", en: "Disneyland Resort Line", color: "#F550A6" },
};

const MODE_SPEED_KMH = { MTR: 45, LRT: 20, KMB: 18, CTB: 18, MTR_BUS: 17, GMB: 20 };
const MODE_WINDING = { MTR: 1.08, LRT: 1.12 };
const MODE_DWELL_MIN = { MTR: 0.5, LRT: 0.4, KMB: 0.3, CTB: 0.3, MTR_BUS: 0.3, GMB: 0.2 };

let catalogPromise = null;
let timetablesPromise = null;
const catalog = {
  loaded: false,
  manifest: null,
  loadedOps: new Set(),
  timetablesLoaded: false,
  timetables: {},
  stopsByOp: {}, // op -> Map(stop_id -> stopObj)
  routesByOp: {}, // op -> Map(route_key -> routeObj)
  routeStopsByOp: {}, // op -> Map(route_key -> [stop_id...])
  stopRoutesByOp: {}, // op -> Map(stop_id -> [routeObj...])
};

const etaCache = new Map();
const jointPartnerCache = new Map();

function destTokensOverlap(aTc, bTc) {
  const clean = (s) => String(s || "").replace(/[()（）\s]/g, "");
  const a = clean(aTc);
  const b = clean(bTc);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const setA = new Set();
  for (let i = 0; i < a.length - 1; i++) setA.add(a.slice(i, i + 2));
  for (let i = 0; i < b.length - 1; i++) {
    if (setA.has(b.slice(i, i + 2))) return true;
  }
  return false;
}

function findJointPartner(op, routeKey, stopId) {
  if (op !== "KMB" && op !== "CTB") return null;
  const jkey = `${op}:${routeKey}:${stopId}`;
  if (jointPartnerCache.has(jkey)) return jointPartnerCache.get(jkey);

  const partnerOp = op === "KMB" ? "CTB" : "KMB";
  const route = catalog.routesByOp[op]?.get(routeKey);
  const stop = catalog.stopsByOp[op]?.get(stopId);
  if (!route || !stop || stop.lat == null || stop.lng == null) {
    jointPartnerCache.set(jkey, null);
    return null;
  }

  const rcUpper = String(route.route_code || "").toUpperCase();
  const partnerRoutes = [];
  for (const r of catalog.routesByOp[partnerOp]?.values() || []) {
    if (String(r.route_code || "").toUpperCase() === rcUpper) partnerRoutes.push(r);
  }
  if (!partnerRoutes.length) {
    jointPartnerCache.set(jkey, null);
    return null;
  }

  const ownSids = catalog.routeStopsByOp[op]?.get(routeKey) || [];
  const ownStops = ownSids
    .map((id) => catalog.stopsByOp[op]?.get(id))
    .filter((s) => s && s.lat != null && s.lng != null);
  const ownOrig = ownStops[0] || null;
  const ownTerm = ownStops[ownStops.length - 1] || null;

  let best = null;
  for (const pr of partnerRoutes) {
    const pSids = catalog.routeStopsByOp[partnerOp]?.get(pr.route_key) || [];
    const pStops = pSids
      .map((id) => catalog.stopsByOp[partnerOp]?.get(id))
      .filter((s) => s && s.lat != null && s.lng != null);
    if (!pStops.length) continue;

    let nearest = null;
    let nearestD = Infinity;
    for (const ps of pStops) {
      if (Math.abs(ps.lat - stop.lat) > 0.003 || Math.abs(ps.lng - stop.lng) > 0.003) continue;
      const d = haversineM(stop.lat, stop.lng, ps.lat, ps.lng);
      if (d < nearestD) {
        nearestD = d;
        nearest = ps;
      }
    }
    if (!nearest || nearestD > 180) continue;

    let dirOk = false;
    const pTerm = pStops[pStops.length - 1];
    if (ownTerm && ownOrig && pTerm) {
      const dTerm = haversineM(pTerm.lat, pTerm.lng, ownTerm.lat, ownTerm.lng);
      const dOrig = haversineM(pTerm.lat, pTerm.lng, ownOrig.lat, ownOrig.lng);
      if (dTerm <= 1200 && dTerm < dOrig) dirOk = true;
    }
    if (!dirOk && destTokensOverlap(route.dest_tc, pr.dest_tc)) dirOk = true;
    if (!dirOk) continue;

    if (!best || nearestD < best.dist) {
      best = { dist: nearestD, operator: partnerOp, route_key: pr.route_key, stop_id: nearest.stop_id };
    }
  }

  jointPartnerCache.set(jkey, best);
  return best;
}

function mergeJointEtas(primaryOp, primaryRk, primaryDir, primaryStopId, primaryEtas, partnerOp, partnerEtas) {
  const merged = [];
  for (const e of primaryEtas || []) {
    merged.push({ ...e, eta_operator: e.eta_operator || primaryOp, joint_operated: true });
  }
  for (const e of partnerEtas || []) {
    if (e.eta_min == null && !e.eta_iso) continue;
    merged.push({
      ...e,
      operator: primaryOp,
      route_key: primaryRk,
      direction: primaryDir,
      stop_id: primaryStopId,
      eta_operator: partnerOp,
      joint_operated: true,
    });
  }
  sortEtas(merged);
  const deduped = [];
  for (const e of merged) {
    const t1 = e.eta_iso ? Date.parse(e.eta_iso) : NaN;
    let dup = false;
    if (!Number.isNaN(t1)) {
      for (const prev of deduped) {
        if (prev.eta_operator === e.eta_operator && prev.eta_iso) {
          const t0 = Date.parse(prev.eta_iso);
          if (!Number.isNaN(t0) && Math.abs(t1 - t0) <= 30000) {
            dup = true;
            break;
          }
        }
      }
    }
    if (!dup) deduped.push(e);
  }
  return deduped;
}

// ---------- Geo helpers ----------
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dp = toRad(lat2 - lat1);
  const dl = toRad(lng2 - lng1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function estimateWalkMin(distM) {
  if (distM <= 25) return 1;
  const base = Math.ceil(distM / 75);
  return Math.max(1, base + (distM > 50 ? 1 : 0));
}

function estimateSegmentedRideMin(stopsSegment, operator) {
  const pts = (stopsSegment || []).filter((s) => s.lat != null && s.lng != null);
  if (pts.length < 2) return Math.max(1, (stopsSegment || []).length);
  const op = (operator || "KMB").toUpperCase();
  const dwell = MODE_DWELL_MIN[op] || 0.3;
  let totalMin = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = haversineM(pts[i].lat, pts[i].lng, pts[i + 1].lat, pts[i + 1].lng);
    if (op === "MTR") {
      const effKm = (d * 1.08) / 1000;
      const speed = d >= 4500 ? 92 : d >= 2500 ? 70 : d >= 1200 ? 54 : 42;
      totalMin += (effKm / speed) * 60 + 0.7;
    } else if (op === "LRT") {
      totalMin += ((d * 1.12) / 1000 / 20) * 60 + dwell;
    } else {
      let speed = 18;
      let winding = 1.24;
      if (d >= 2000) {
        speed = 52;
        winding = 1.14;
      } else if (d >= 800) {
        speed = 32;
        winding = 1.18;
      }
      totalMin += ((d * winding) / 1000 / speed) * 60 + dwell;
    }
  }
  const endDwell = op === "MTR" ? 0.35 : dwell;
  return Math.max(1, Math.round(Math.max(1, totalMin - endDwell)));
}

function hhmmToMin(str) {
  if (!str) return null;
  const parts = String(str).split(":");
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  return Number.isNaN(h) || Number.isNaN(m) ? null : h * 60 + m;
}

function getTimetableForRoute(op, route) {
  if (!route) return null;
  const ttMap = catalog.timetables || {};
  let entry = null;
  if (op === "GMB") {
    const rid = route.extra?.route_id || route.route_key.split(":")[0];
    const rseq = route.extra?.route_seq || route.direction || "1";
    entry = ttMap[`GMB:${rid}:${rseq}`] || ttMap[`GMB:${rid}:1`];
  } else {
    const rc = String(route.route_code || "").toUpperCase();
    const dir = String(route.direction || "O").toUpperCase();
    entry = ttMap[`${op}:${rc}:${dir}`] || ttMap[`${op}:${rc}:O`] || ttMap[`${op}:${rc}:I`];
  }
  if (!entry) return null;
  return {
    operator: op,
    route_code: route.route_code,
    direction: route.direction,
    full_fare: entry.f ?? null,
    schedule: entry.s || {},
    source: "HKSAR Transport Department GTFS (static.data.gov.hk/td/pt-headway-en/gtfs.zip)",
  };
}

function lookupScheduleHeadway(tt, dtMs) {
  if (!tt?.schedule) return { headway_min: null, after_last_bus: false, before_first_bus: false, first_bus: null, last_bus: null };
  // Compute HK (UTC+8) weekday and minute-of-day
  const hkDate = new Date(dtMs + 8 * 3600000);
  const wd = hkDate.getUTCDay(); // 0=Sun, 6=Sat
  const dayKey = wd === 0 ? "holiday" : wd === 6 ? "saturday" : "weekday";
  const day = tt.schedule[dayKey] || tt.schedule.weekday;
  if (!day) return { headway_min: null, after_last_bus: false, before_first_bus: false, first_bus: null, last_bus: null };

  const curMin = hkDate.getUTCHours() * 60 + hkDate.getUTCMinutes();
  const firstM = hhmmToMin(day.first);
  const lastM = hhmmToMin(day.last);
  let adjCur = curMin;
  let afterLast = false;
  let beforeFirst = false;
  if (firstM !== null && curMin < firstM) {
    if (lastM !== null && lastM >= 1440 && curMin + 1440 <= lastM + 15) {
      adjCur = curMin + 1440;
    } else if (curMin < firstM - 15) {
      if (curMin < 300) {
        afterLast = true;
      } else {
        beforeFirst = true;
      }
    }
  } else if (lastM !== null && curMin > lastM + 15) {
    afterLast = true;
  }
  let hw = null;
  for (const p of day.periods || []) {
    const st = hhmmToMin(p.start);
    const et = hhmmToMin(p.end);
    if (st !== null && et !== null && adjCur >= st && adjCur <= et) {
      hw = Math.round((p.min_hw + p.max_hw) / 2);
      break;
    }
  }
  if (hw === null && !afterLast && !beforeFirst && (day.periods || []).length) {
    const lp = day.periods[day.periods.length - 1];
    hw = Math.round((lp.min_hw + lp.max_hw) / 2);
  }
  return { headway_min: hw, after_last_bus: afterLast, before_first_bus: beforeFirst, first_bus: day.first || null, last_bus: day.last || null };
}

function hk80ToWgs84(easting, northing) {
  const n0 = 819069.8;
  const e0 = 836694.05;
  const phi0 = ((22 + 18 / 60 + 43.68 / 3600) * Math.PI) / 180;
  const lam0 = ((114 + 10 / 60 + 42.8 / 3600) * Math.PI) / 180;
  const a = 6378388.0;
  const f = 1 / 297.0;
  const e2 = 2 * f - f * f;
  const a0 = 1 - e2 / 4 - (3 * e2 * e2) / 64;
  const a2 = (3 / 8) * (e2 + (e2 * e2) / 4);
  const a4 = (15 / 256) * (e2 * e2);
  const mPhi0 = a * (a0 * phi0 - a2 * Math.sin(2 * phi0) + a4 * Math.sin(4 * phi0));
  const mP = mPhi0 + (northing - n0);
  let phiP = mP / (a * a0);
  for (let i = 0; i < 8; i++) {
    const fv = a * (a0 * phiP - a2 * Math.sin(2 * phiP) + a4 * Math.sin(4 * phiP)) - mP;
    const dfv = a * (a0 - 2 * a2 * Math.cos(2 * phiP) + 4 * a4 * Math.cos(4 * phiP));
    phiP -= fv / dfv;
  }
  const sinP = Math.sin(phiP);
  const cosP = Math.cos(phiP);
  const tanP = Math.tan(phiP);
  const vP = a / Math.sqrt(1 - e2 * sinP * sinP);
  const rhoP = (a * (1 - e2)) / Math.pow(1 - e2 * sinP * sinP, 1.5);
  const psiP = vP / rhoP;
  const de = easting - e0;
  const x = de / vP;
  const latHk =
    phiP - (tanP / rhoP) * ((de * x) / 2) * (1 - (x * x) / 12 * (4 * psiP * psiP + psiP - tanP * tanP));
  const lngHk = lam0 + (x / cosP) * (1 - ((x * x) / 6) * (psiP + 2 * tanP * tanP));
  return [
    Number(((latHk * 180) / Math.PI - 5.5 / 3600).toFixed(6)),
    Number(((lngHk * 180) / Math.PI + 8.8 / 3600).toFixed(6)),
  ];
}

// ---------- Catalog loading (resilient, non-blocking timetables, native ?v= cache busting) ----------
async function fetchJsonWithRetry(url, retries = 1) {
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.json();
    } catch (err) {
      lastErr = err;
      if (i < retries) await new Promise((r) => setTimeout(r, 350 * (i + 1)));
    }
  }
  throw lastErr;
}

function loadTimetablesLazy() {
  if (catalog.timetablesLoaded) return Promise.resolve(catalog.timetables);
  if (timetablesPromise) return timetablesPromise;
  const file = catalog.manifest?.timetables?.file;
  if (!file) return Promise.resolve(catalog.timetables);
  const ver = encodeURIComponent(catalog.manifest?.generated_at || "1");
  timetablesPromise = fetchJsonWithRetry(`./static-data/${file}?v=${ver}`, 1)
    .then((data) => {
      catalog.timetables = data || {};
      catalog.timetablesLoaded = true;
      return catalog.timetables;
    })
    .catch(() => {
      timetablesPromise = null;
      return catalog.timetables;
    });
  return timetablesPromise;
}

async function ensureCatalog() {
  if (catalog.loaded && catalog.loadedOps.size === OPS.length) return catalog;
  if (catalogPromise) return catalogPromise;

  catalogPromise = (async () => {
    try {
      if (!catalog.manifest) {
        catalog.manifest = await fetchJsonWithRetry(`./static-data/manifest.json?t=${Date.now()}`, 1);
      }
      const ver = encodeURIComponent(catalog.manifest.generated_at || "1");

      const loaders = OPS.map(async (op) => {
        if (catalog.loadedOps.has(op)) return;
        const meta = catalog.manifest.operators?.[op];
        if (!catalog.stopsByOp[op]) catalog.stopsByOp[op] = new Map();
        if (!catalog.routesByOp[op]) catalog.routesByOp[op] = new Map();
        if (!catalog.routeStopsByOp[op]) catalog.routeStopsByOp[op] = new Map();
        if (!catalog.stopRoutesByOp[op]) catalog.stopRoutesByOp[op] = new Map();
        if (!meta?.file) {
          catalog.loadedOps.add(op);
          return;
        }

        const stopsMap = new Map();
        const routesMap = new Map();
        const rsMap = new Map();
        const srMap = new Map();

        try {
          const data = await fetchJsonWithRetry(`./static-data/${meta.file}?v=${ver}`, 1);
          for (const [sid, arr] of Object.entries(data.stops || {})) {
            stopsMap.set(sid, {
              operator: op,
              stop_id: sid,
              name_tc: arr[0] || sid,
              name_en: arr[1] || sid,
              lat: arr[2],
              lng: arr[3],
              extra: {},
            });
          }
          for (const r of data.routes || []) {
            const routeObj = {
              operator: op,
              route_key: r[0],
              route_code: r[1],
              direction: r[2],
              service_type: r[3],
              orig_tc: r[4],
              orig_en: r[5],
              dest_tc: r[6],
              dest_en: r[7],
              extra: r[8] || {},
            };
            routesMap.set(routeObj.route_key, routeObj);
            const sids = r[9] || [];
            rsMap.set(routeObj.route_key, sids);
            for (const sid of sids) {
              if (!srMap.has(sid)) srMap.set(sid, []);
              srMap.get(sid).push(routeObj);
            }
          }
          catalog.stopsByOp[op] = stopsMap;
          catalog.routesByOp[op] = routesMap;
          catalog.routeStopsByOp[op] = rsMap;
          catalog.stopRoutesByOp[op] = srMap;
          if (routesMap.size > 0 || (meta.routes_count || 0) === 0) {
            catalog.loadedOps.add(op);
          }
        } catch {
          // Leave op out of loadedOps so next query automatically retries it instead of locking empty!
        }
      });

      await Promise.all(loaders);
      catalog.loaded = catalog.loadedOps.size === OPS.length;
      // Kick off 2.9MB timetables.json in background without blocking route search / nearby!
      loadTimetablesLazy();
      return catalog;
    } finally {
      catalogPromise = null;
    }
  })();

  return catalogPromise;
}

// ---------- Direct Official CORS API Fetchers ----------
async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { cache: "no-store", ...opts });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function parseIsoEta(str) {
  if (!str) return { eta_iso: null, eta_min: null, expired: false };
  const normalized = str.includes("T") ? str : `${str.replace(" ", "T")}+08:00`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return { eta_iso: null, eta_min: null, expired: false };
  const rawDiffMs = d.getTime() - Date.now();
  if (rawDiffMs < -30000) return { eta_iso: null, eta_min: null, expired: true };
  const diffMin = Math.max(0, Math.round(rawDiffMs / 60000));
  return { eta_iso: d.toISOString(), eta_min: diffMin, expired: false };
}

function parseLrtMin(en, ch) {
  const e = (en || "").trim().toLowerCase();
  const c = (ch || "").trim();
  if ((e === "-" || e === "") && (c === "-" || c === "")) return null;
  if (e.includes("arriving") || e.includes("departing") || c.includes("即將") || c.includes("正在") || c.includes("到達")) {
    return 0;
  }
  const m = (e || c).match(/(\d+)/);
  return m ? Number(m[1]) : null;
}

function sortEtas(list) {
  return list.sort((a, b) => {
    const ta = a.eta_iso ? Date.parse(a.eta_iso) : NaN;
    const tb = b.eta_iso ? Date.parse(b.eta_iso) : NaN;
    const an = a.eta_min === null || a.eta_min === undefined;
    const bn = b.eta_min === null || b.eta_min === undefined;
    if (Number.isNaN(ta) && Number.isNaN(tb)) {
      if (an !== bn) return an ? 1 : -1;
      if (!an && a.eta_min !== b.eta_min) return a.eta_min - b.eta_min;
      return (a.seq || 99) - (b.seq || 99);
    }
    if (Number.isNaN(ta) !== Number.isNaN(tb)) return Number.isNaN(ta) ? 1 : -1;
    if (ta !== tb) return ta - tb;
    return (a.seq || 99) - (b.seq || 99);
  });
}

function mtrApiDir(dir) {
  const d = (dir || "").toUpperCase();
  return d.endsWith("UT") || d === "UP" ? "UP" : "DOWN";
}

async function fetchStopEtas(op, stopId, bypassCache = false) {
  await ensureCatalog();
  const key = `stop:${op}:${stopId}`;
  const cached = etaCache.get(key);
  if (!bypassCache && cached && Date.now() - cached.ts <= ETA_CACHE_TTL_MS) {
    return cached.data;
  }

  let out = [];
  try {
    if (op === "KMB") {
      const res = await fetchJson(`https://data.etabus.gov.hk/v1/transport/kmb/stop-eta/${encodeURIComponent(stopId)}`);
      out = (res.data || [])
        .map((it) => {
          const { eta_iso, eta_min, expired } = parseIsoEta(it.eta);
          if (expired) return null;
          const dir = String(it.dir || "O").toUpperCase();
          const st = String(it.service_type || "1");
          return {
            operator: "KMB",
            route_code: String(it.route || ""),
            route_key: `${it.route}:${dir}:${st}`,
            direction: dir,
            stop_id: stopId,
            dest_tc: it.dest_tc || "",
            dest_en: it.dest_en || "",
            eta_iso,
            eta_min,
            platform: null,
            train_length: null,
            remark_tc: it.rmk_tc || "",
            remark_en: it.rmk_en || "",
            seq: Number(it.eta_seq || 1),
            color: null,
          };
        })
        .filter(Boolean);
    } else if (op === "CTB") {
      const routes = catalog.stopRoutesByOp.CTB.get(stopId) || [];
      const codes = [...new Set(routes.map((r) => r.route_code))].slice(0, 14);
      const chunks = await Promise.all(
        codes.map((code) => fetchRouteStopEtas("CTB", `${code}:O:1`, stopId, bypassCache, true).catch(() => []))
      );
      out = chunks.flat();
    } else if (op === "GMB") {
      const res = await fetchJson(`https://data.etagmb.gov.hk/eta/stop/${encodeURIComponent(stopId)}`);
      for (const entry of res.data || []) {
        if (!entry.enabled) continue;
        const rk = `${entry.route_id}:${entry.route_seq || 1}`;
        const rObj = catalog.routesByOp.GMB.get(rk);
        for (const it of entry.eta || []) {
          const parsed = parseIsoEta(it.timestamp);
          const eta_min = typeof it.diff === "number" ? it.diff : parsed.eta_min;
          const eta_iso = parsed.eta_iso || (eta_min !== null ? new Date(Date.now() + eta_min * 60000).toISOString() : null);
          out.push({
            operator: "GMB",
            route_code: rObj?.route_code || String(entry.route_id),
            route_key: rk,
            direction: String(entry.route_seq || 1),
            stop_id: stopId,
            dest_tc: rObj?.dest_tc || "",
            dest_en: rObj?.dest_en || "",
            eta_iso,
            eta_min,
            platform: null,
            train_length: null,
            remark_tc: it.remarks_tc || "",
            remark_en: it.remarks_en || "",
            seq: Number(it.eta_seq || 1),
            color: null,
          });
        }
      }
    } else if (op === "MTR") {
      const routes = catalog.stopRoutesByOp.MTR.get(stopId) || [];
      const lines = [...new Set(routes.map((r) => r.route_code))];
      const chunks = await Promise.all(
        lines.map((line) => fetchMtrSchedule(line, stopId, null).catch(() => []))
      );
      out = chunks.flat();
    } else if (op === "LRT") {
      out = await fetchLrtSchedule(stopId, null, null);
    } else if (op === "MTR_BUS") {
      const routes = catalog.stopRoutesByOp.MTR_BUS.get(stopId) || [];
      const chunks = await Promise.all(
        routes.map((r) => fetchMtrBusSchedule(r.route_code, stopId, r.direction, r.route_key, r.dest_tc, r.dest_en).catch(() => []))
      );
      out = chunks.flat();
    }
  } catch {
    out = [];
  }

  // Auto-merge partner KMB<->CTB ETAs for joint-operated routes serving this stop
  if (op === "KMB" || op === "CTB") {
    const staticRoutes = catalog.stopRoutesByOp[op]?.get(stopId) || [];
    const jointTargets = [];
    const seenRk = new Set();
    for (const sr of staticRoutes) {
      if (seenRk.has(sr.route_key)) continue;
      seenRk.add(sr.route_key);
      const partner = findJointPartner(op, sr.route_key, stopId);
      if (partner) jointTargets.push({ sr, partner });
    }
    if (jointTargets.length) {
      const jointRkSet = new Set(jointTargets.map((x) => x.sr.route_key));
      const byRk = new Map();
      const others = [];
      for (const e of out) {
        if (jointRkSet.has(e.route_key)) {
          if (!byRk.has(e.route_key)) byRk.set(e.route_key, []);
          byRk.get(e.route_key).push(e);
        } else {
          others.push(e);
        }
      }
      const mergedChunks = await Promise.all(
        jointTargets.map(async ({ sr, partner }) => {
          const pEtas = await fetchRouteStopEtas(partner.operator, partner.route_key, partner.stop_id, bypassCache, false, false).catch(() => []);
          return mergeJointEtas(op, sr.route_key, sr.direction, stopId, byRk.get(sr.route_key) || [], partner.operator, pEtas);
        })
      );
      out = [...others, ...mergedChunks.flat()];
    }
  }

  sortEtas(out);
  etaCache.set(key, { ts: Date.now(), data: out });
  return out;
}

async function fetchRouteStopEtas(
  op,
  routeKey,
  stopId,
  bypassCache = false,
  ignoreDirFilter = false,
  includeJoint = true,
  expectedSeq = null
) {
  await ensureCatalog();
  const key = `rs:${op}:${routeKey}:${stopId}:${ignoreDirFilter ? "all" : "dir"}:${includeJoint ? "j" : "s"}:${expectedSeq ?? "any"}`;
  const cached = etaCache.get(key);
  if (!bypassCache && cached && Date.now() - cached.ts <= ETA_CACHE_TTL_MS) {
    return cached.data;
  }

  const route = catalog.routesByOp[op]?.get(routeKey);
  const partner = includeJoint && !ignoreDirFilter && (op === "KMB" || op === "CTB") ? findJointPartner(op, routeKey, stopId) : null;
  const partnerPromise = partner
    ? fetchRouteStopEtas(partner.operator, partner.route_key, partner.stop_id, bypassCache, false, false).catch(() => [])
    : null;
  let out = [];
  try {
    if (op === "KMB") {
      const [rc, dir, st] = route ? [route.route_code, route.direction, route.service_type] : routeKey.split(":");
      const res = await fetchJson(
        `https://data.etabus.gov.hk/v1/transport/kmb/eta/${encodeURIComponent(stopId)}/${encodeURIComponent(rc)}/${encodeURIComponent(st || "1")}`
      );
      let rows = (res.data || []).filter((it) => !dir || String(it.dir || "").toUpperCase() === dir.toUpperCase());
      if (expectedSeq != null) {
        const distinctSeqs = new Set(rows.map((it) => Number(it.seq || 0)).filter((n) => n > 0));
        if (distinctSeqs.size > 1 && distinctSeqs.has(Number(expectedSeq))) {
          rows = rows.filter((it) => Number(it.seq || 0) === Number(expectedSeq));
        }
      }
      out = rows
        .map((it) => {
          const { eta_iso, eta_min, expired } = parseIsoEta(it.eta);
          if (expired) return null;
          return {
            operator: "KMB",
            route_code: rc,
            route_key: routeKey,
            direction: dir,
            stop_id: stopId,
            dest_tc: it.dest_tc || route?.dest_tc || "",
            dest_en: it.dest_en || route?.dest_en || "",
            eta_iso,
            eta_min,
            platform: null,
            train_length: null,
            remark_tc: it.rmk_tc || "",
            remark_en: it.rmk_en || "",
            seq: Number(it.eta_seq || 1),
            color: null,
          };
        })
        .filter(Boolean);
    } else if (op === "CTB") {
      const [rc, dir] = route ? [route.route_code, route.direction] : routeKey.split(":");
      const res = await fetchJson(
        `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${encodeURIComponent(stopId)}/${encodeURIComponent(rc)}`
      );
      out = (res.data || [])
        .filter((it) => ignoreDirFilter || !dir || !it.dir || String(it.dir).toUpperCase() === dir.toUpperCase())
        .map((it) => {
          const { eta_iso, eta_min, expired } = parseIsoEta(it.eta);
          if (expired) return null;
          const itemDir = String(it.dir || dir || "O").toUpperCase();
          return {
            operator: "CTB",
            route_code: rc,
            route_key: `${rc}:${itemDir}:1`,
            direction: itemDir,
            stop_id: stopId,
            dest_tc: it.dest_tc || route?.dest_tc || "",
            dest_en: it.dest_en || route?.dest_en || "",
            eta_iso,
            eta_min,
            platform: null,
            train_length: null,
            remark_tc: it.rmk_tc || "",
            remark_en: it.rmk_en || "",
            seq: Number(it.eta_seq || 1),
            color: null,
          };
        })
        .filter(Boolean);
    } else if (op === "GMB") {
      let sids = catalog.routeStopsByOp.GMB.get(routeKey) || [];
      let stopSeq = sids.indexOf(String(stopId)) + 1;
      if (stopSeq <= 0 && /^\d+:\d+$/.test(String(routeKey))) {
        await ensureRouteStopsStatic("GMB", String(routeKey));
        sids = catalog.routeStopsByOp.GMB.get(routeKey) || [];
        stopSeq = sids.indexOf(String(stopId)) + 1;
      }
      const curRoute = catalog.routesByOp.GMB.get(routeKey) || route;
      const rid = curRoute?.extra?.route_id || routeKey.split(":")[0];
      const rseq = curRoute?.extra?.route_seq || routeKey.split(":")[1] || 1;
      if (rid && stopSeq > 0) {
        const res = await fetchJson(`https://data.etagmb.gov.hk/eta/route-stop/${rid}/${rseq}/${stopSeq}`);
        const d = res.data || {};
        if (d.enabled !== false) {
          out = (d.eta || []).map((it) => {
            const parsed = parseIsoEta(it.timestamp);
            const eta_min = typeof it.diff === "number" ? it.diff : parsed.eta_min;
            const eta_iso = parsed.eta_iso || (eta_min !== null ? new Date(Date.now() + eta_min * 60000).toISOString() : null);
            return {
              operator: "GMB",
              route_code: curRoute?.route_code || String(rid),
              route_key: routeKey,
              direction: String(rseq),
              stop_id: stopId,
              dest_tc: curRoute?.dest_tc || "",
              dest_en: curRoute?.dest_en || "",
              eta_iso,
              eta_min,
              platform: null,
              train_length: null,
              remark_tc: it.remarks_tc || "",
              remark_en: it.remarks_en || "",
              seq: Number(it.eta_seq || 1),
              color: null,
            };
          });
        }
      }
    } else if (op === "MTR") {
      const [line, dir] = route ? [route.route_code, route.direction] : routeKey.split(":");
      out = await fetchMtrSchedule(line, stopId, dir);
    } else if (op === "LRT") {
      const rno = route?.route_code || routeKey.split(":")[0];
      out = await fetchLrtSchedule(stopId, rno, route?.dest_tc || null);
      if (!out.length && route?.dest_tc) {
        out = await fetchLrtSchedule(stopId, rno, null);
      }
    } else if (op === "MTR_BUS") {
      const rc = route?.route_code || routeKey.split(":")[0].split("-")[0];
      const dir = route?.direction || routeKey.split(":")[1] || "O";
      out = await fetchMtrBusSchedule(rc, stopId, dir, routeKey, route?.dest_tc || "", route?.dest_en || "");
    }
  } catch {
    out = [];
  }

  if (partner && partnerPromise) {
    const partnerEtas = await partnerPromise;
    const primaryDir = route?.direction || routeKey.split(":")[1] || "O";
    out = mergeJointEtas(op, routeKey, primaryDir, stopId, out, partner.operator, partnerEtas);
  } else {
    sortEtas(out);
  }
  etaCache.set(key, { ts: Date.now(), data: out });
  return out;
}

async function fetchMtrSchedule(line, sta, dirFilter) {
  const res = await fetchJson(
    `https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php?line=${encodeURIComponent(line)}&sta=${encodeURIComponent(sta)}&lang=TC`
  );
  if (!res || res.status === 0) return [];
  const entry = res.data?.[`${line}-${sta}`] || {};
  const meta = MTR_LINES[line] || { tc: line, en: line, color: "#0075C2" };
  const targetDir = dirFilter ? mtrApiDir(dirFilter) : null;
  const out = [];
  for (const apiDir of ["UP", "DOWN"]) {
    if (targetDir && apiDir !== targetDir) continue;
    const csvDir = dirFilter || (apiDir === "UP" ? "UT" : "DT");
    for (const tr of entry[apiDir] || []) {
      if (String(tr.valid || "Y").toUpperCase() === "N") continue;
      const destStop = catalog.stopsByOp.MTR?.get(tr.dest);
      const parsed = parseIsoEta(tr.time);
      const eta_min = tr.ttnt !== undefined && tr.ttnt !== "" && !Number.isNaN(Number(tr.ttnt)) ? Math.max(0, Number(tr.ttnt)) : parsed.eta_min;
      const eta_iso = parsed.eta_iso || (eta_min !== null ? new Date(Date.now() + eta_min * 60000).toISOString() : null);
      out.push({
        operator: "MTR",
        route_code: line,
        route_key: `${line}:${csvDir}`,
        direction: csvDir,
        stop_id: sta,
        dest_tc: destStop?.name_tc || tr.dest || "",
        dest_en: destStop?.name_en || tr.dest || "",
        eta_iso,
        eta_min,
        platform: tr.plat ? String(tr.plat) : null,
        train_length: null,
        remark_tc: meta.tc,
        remark_en: meta.en,
        seq: Number(tr.seq || 1),
        color: meta.color,
      });
    }
  }
  return out;
}

async function fetchLrtSchedule(stopId, routeFilter, destFilterTc) {
  const res = await fetchJson(`https://rt.data.gov.hk/v1/transport/mtr/lrt/getSchedule?station_id=${encodeURIComponent(stopId)}`);
  if (!res || res.status === 0) return [];
  const out = [];
  const counters = {};
  for (const plat of res.platform_list || []) {
    const pid = plat.platform_id !== undefined ? String(plat.platform_id) : null;
    for (const it of plat.route_list || []) {
      const rno = String(it.route_no || "").trim();
      if (!rno) continue;
      if (routeFilter && rno.toUpperCase() !== routeFilter.toUpperCase()) continue;
      const dest_tc = (it.dest_ch || "").trim();
      const dest_en = (it.dest_en || "").trim();
      if (destFilterTc && dest_tc && !dest_tc.includes(destFilterTc) && !destFilterTc.includes(dest_tc)) continue;
      const eta_min = parseLrtMin(it.time_en, it.time_ch);
      const eta_iso = eta_min !== null ? new Date(Date.now() + eta_min * 60000).toISOString() : null;
      const ck = `${rno}|${dest_tc}`;
      counters[ck] = (counters[ck] || 0) + 1;
      out.push({
        operator: "LRT",
        route_code: rno,
        route_key: `${rno}:1`,
        direction: "1",
        stop_id: String(stopId),
        dest_tc,
        dest_en,
        eta_iso,
        eta_min,
        platform: pid,
        train_length: typeof it.train_length === "number" ? it.train_length : null,
        remark_tc: (it.routeRemarkChi2 || it.time_ch || "").trim(),
        remark_en: (it.routeRemarkEng2 || it.time_en || "").trim(),
        seq: counters[ck],
        color: null,
      });
    }
  }
  return out;
}

async function fetchMtrBusSchedule(routeCode, stopIdFilter, direction, routeKey, destTc, destEn) {
  const res = await fetchJson("https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: "zh", routeName: routeCode }),
  });
  const out = [];
  for (const bs of res.busStop || []) {
    const bsId = String(bs.busStopId || "");
    if (stopIdFilter && bsId !== stopIdFilter) continue;
    (bs.bus || []).forEach((b, i) => {
      const arrS = Number(b.arrivalTimeInSecond);
      const depS = Number(b.departureTimeInSecond);
      let sec = null;
      let textRmk = "";
      if (!Number.isNaN(arrS) && arrS >= 0 && arrS < 86400) {
        sec = arrS;
        textRmk = (b.arrivalTimeText || "").trim();
      } else if (!Number.isNaN(depS) && depS >= 0 && depS < 86400) {
        sec = depS;
        textRmk = (b.departureTimeText || "").trim();
      }
      const eta_min = sec !== null ? Math.max(0, Math.round(sec / 60)) : null;
      const eta_iso = sec !== null ? new Date(Date.now() + sec * 1000).toISOString() : null;
      const sched = String(b.isScheduled) === "1";
      out.push({
        operator: "MTR_BUS",
        route_code: routeCode,
        route_key: routeKey || `${routeCode}:${direction}`,
        direction,
        stop_id: bsId,
        dest_tc: destTc,
        dest_en: destEn,
        eta_iso,
        eta_min,
        platform: null,
        train_length: null,
        remark_tc: b.busRemark || (sched ? "原定班次" : "") || textRmk,
        remark_en: sched ? "Scheduled" : "",
        seq: i + 1,
        color: null,
      });
    });
  }
  return out;
}

// On-demand hydration if a CTB/GMB route has empty stops in static catalog
async function ensureRouteStopsStatic(op, routeKey) {
  await ensureCatalog();
  let route = catalog.routesByOp[op]?.get(routeKey);
  let sids = catalog.routeStopsByOp[op]?.get(routeKey) || [];

  if (op === "KMB" && route && sids.length === 0) {
    try {
      const dirWord = route.direction === "O" ? "outbound" : "inbound";
      const res = await fetchJson(
        `https://data.etabus.gov.hk/v1/transport/kmb/route-stop/${encodeURIComponent(route.route_code)}/${dirWord}/${encodeURIComponent(route.service_type || "1")}`
      );
      sids = (res.data || []).map((x) => String(x.stop));
      catalog.routeStopsByOp.KMB.set(routeKey, sids);
    } catch {
      // ignore
    }
  } else if (op === "CTB" && route && sids.length === 0) {
    try {
      const dirWord = route.direction === "O" ? "outbound" : "inbound";
      const res = await fetchJson(
        `https://rt.data.gov.hk/v2/transport/citybus/route-stop/CTB/${encodeURIComponent(route.route_code)}/${dirWord}`
      );
      sids = (res.data || []).map((x) => String(x.stop));
      catalog.routeStopsByOp.CTB.set(routeKey, sids);
      const missing = sids.filter((id) => !catalog.stopsByOp.CTB.get(id)?.lat);
      await Promise.all(
        missing.slice(0, 40).map(async (id) => {
          try {
            const sr = await fetchJson(`https://rt.data.gov.hk/v2/transport/citybus/stop/${id}`);
            const d = sr.data || {};
            if (d.stop) {
              catalog.stopsByOp.CTB.set(id, {
                operator: "CTB",
                stop_id: id,
                name_tc: d.name_tc || id,
                name_en: d.name_en || id,
                lat: Number(d.lat),
                lng: Number(d.long),
                extra: {},
              });
            }
          } catch {
            // ignore
          }
        })
      );
    } catch {
      // ignore
    }
  } else if (op === "GMB" && ((!route && /^\d+:\d+$/.test(routeKey)) || (route && (routeKey.startsWith("CATALOG:") || sids.length === 0)))) {
    try {
      let rid = route?.extra?.route_id;
      let rseq = route?.extra?.route_seq || 1;
      if (!route && /^\d+:\d+$/.test(routeKey)) {
        const [ridStr, rseqStr] = routeKey.split(":");
        rid = Number(ridStr);
        rseq = Number(rseqStr) || 1;
        const rRes = await fetchJson(`https://data.etagmb.gov.hk/route/${rid}`);
        const variants = Array.isArray(rRes.data) ? rRes.data : rRes.data ? [rRes.data] : [];
        for (const v of variants) {
          const vRid = Number(v.route_id || rid);
          const vRegion = String(v.region || "");
          const vCode = String(v.route_code || "");
          for (const d of v.directions || []) {
            const dSeq = Number(d.route_seq || 1);
            const dRk = `${vRid}:${dSeq}`;
            catalog.routesByOp.GMB.set(dRk, {
              operator: "GMB",
              route_key: dRk,
              route_code: vCode,
              direction: String(dSeq),
              service_type: vRegion,
              orig_tc: d.orig_tc || "",
              orig_en: d.orig_en || "",
              dest_tc: d.dest_tc || "",
              dest_en: d.dest_en || "",
              extra: {
                region: vRegion,
                route_id: vRid,
                route_seq: dSeq,
                description_tc: v.description_tc || "",
                description_en: v.description_en || "",
                hydrated: true,
              },
            });
          }
          if (vRegion && vCode) {
            catalog.routesByOp.GMB.delete(`CATALOG:${vRegion}:${vCode}`);
          }
        }
        route = catalog.routesByOp.GMB.get(routeKey) || null;
      } else if (route && !rid) {
        const region = route.extra?.region || route.service_type;
        const rRes = await fetchJson(`https://data.etagmb.gov.hk/route/${region}/${encodeURIComponent(route.route_code)}`);
        const first = (rRes.data || [])[0];
        const firstDir = first?.directions?.[0];
        if (first && firstDir) {
          rid = first.route_id;
          rseq = firstDir.route_seq || 1;
          routeKey = `${rid}:${rseq}`;
          route = {
            operator: "GMB",
            route_key: routeKey,
            route_code: route.route_code,
            direction: String(rseq),
            service_type: region,
            orig_tc: firstDir.orig_tc || "",
            orig_en: firstDir.orig_en || "",
            dest_tc: firstDir.dest_tc || "",
            dest_en: firstDir.dest_en || "",
            extra: { region, route_id: rid, route_seq: rseq, hydrated: true },
          };
          catalog.routesByOp.GMB.set(routeKey, route);
        }
      }
      if (rid && route) {
        const rsRes = await fetchJson(`https://data.etagmb.gov.hk/route-stop/${rid}/${rseq}`);
        const rStops = rsRes.data?.route_stops || [];
        sids = rStops.map((x) => String(x.stop_id));
        catalog.routeStopsByOp.GMB.set(routeKey, sids);
        for (const x of rStops) {
          const sid = String(x.stop_id);
          if (!catalog.stopsByOp.GMB.has(sid)) {
            catalog.stopsByOp.GMB.set(sid, {
              operator: "GMB",
              stop_id: sid,
              name_tc: x.name_tc || sid,
              name_en: x.name_en || sid,
              lat: null,
              lng: null,
              extra: {},
            });
          }
        }
        const missing = sids.filter((id) => catalog.stopsByOp.GMB.get(id)?.lat == null);
        await Promise.all(
          missing.slice(0, 40).map(async (id) => {
            try {
              const sr = await fetchJson(`https://data.etagmb.gov.hk/stop/${id}`);
              const wgs = sr.data?.coordinates?.wgs84;
              if (wgs) {
                const cur = catalog.stopsByOp.GMB.get(id);
                cur.lat = Number(wgs.latitude);
                cur.lng = Number(wgs.longitude);
              }
            } catch {
              // ignore
            }
          })
        );
      }
    } catch {
      // ignore
    }
  }

  const stops = sids.map((sid, idx) => {
    const s = catalog.stopsByOp[op]?.get(sid);
    return {
      operator: op,
      route_key: routeKey,
      seq: idx + 1,
      stop_id: sid,
      name_tc: s?.name_tc || sid,
      name_en: s?.name_en || sid,
      lat: s?.lat ?? null,
      lng: s?.lng ?? null,
      extra: s?.extra || {},
    };
  });
  return { route, route_key: routeKey, stops };
}

// ---------- Bookmarks in localStorage ----------
function loadBmStore() {
  try {
    const raw = localStorage.getItem(BM_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.groups) && parsed.groups.length) return parsed;
    }
  } catch {
    // fallback
  }
  const now = new Date().toISOString();
  const initial = {
    nextGroupId: 4,
    nextBmId: 1,
    groups: [
      { id: 1, name: "返工", icon: "briefcase", sort_order: 0, created_at: now, bookmarks: [] },
      { id: 2, name: "放工", icon: "home", sort_order: 1, created_at: now, bookmarks: [] },
      { id: 3, name: "屋企附近", icon: "map-pin", sort_order: 2, created_at: now, bookmarks: [] },
    ],
  };
  saveBmStore(initial);
  return initial;
}

function saveBmStore(store) {
  localStorage.setItem(BM_STORAGE_KEY, JSON.stringify(store));
}

// ---------- Transfer Engine (exact JS port) ----------
function cumulativeRouteDist(stops, startSeq, endSeq) {
  const seg = stops.filter((s) => s.seq >= startSeq && s.seq <= endSeq && s.lat != null && s.lng != null);
  if (seg.length < 2) return { dist: 0, hops: Math.max(1, endSeq - startSeq) };
  let total = 0;
  for (let i = 0; i < seg.length - 1; i++) {
    total += haversineM(seg[i].lat, seg[i].lng, seg[i + 1].lat, seg[i + 1].lng);
  }
  return { dist: total, hops: seg.length - 1 };
}

function matchStopPairs(eligibleA, eligibleB, maxWalkM, allStopsA, boardSeqA, opA) {
  const scan = (radius) => {
    const found = [];
    for (const sa of eligibleA) {
      for (const sb of eligibleB) {
        if (Math.abs(sa.lat - sb.lat) > 0.009 || Math.abs(sa.lng - sb.lng) > 0.01) continue;
        const dist = haversineM(sa.lat, sa.lng, sb.lat, sb.lng);
        if (dist <= radius) {
          const startSeq = boardSeqA ?? (allStopsA[0]?.seq || 1);
          const segStops = allStopsA.filter((s) => s.seq >= startSeq && s.seq <= sa.seq && s.lat != null && s.lng != null);
          found.push({
            alight_stop: sa,
            board_stop: sb,
            walk_distance_m: Math.round(dist),
            estimated_walk_min: estimateWalkMin(dist),
            estimated_ride_min: estimateSegmentedRideMin(segStops, opA),
            exact_overlap: dist <= 30 || (sa.name_tc === sb.name_tc && dist <= 120),
          });
        }
      }
    }
    return found;
  };

  let usedRadius = maxWalkM;
  let relaxed = false;
  let raw = scan(maxWalkM);
  if (!raw.length && maxWalkM < 650) {
    usedRadius = 650;
    relaxed = true;
    raw = scan(usedRadius);
  }

  raw.sort((a, b) => Number(b.exact_overlap) - Number(a.exact_overlap) || a.walk_distance_m - b.walk_distance_m || a.alight_stop.seq - b.alight_stop.seq);
  const deduped = [];
  const seenA = new Set();
  const seenNames = new Set();
  for (const p of raw) {
    const np = `${p.alight_stop.name_tc}|${p.board_stop.name_tc}`;
    if (seenA.has(p.alight_stop.stop_id) || seenNames.has(np)) continue;
    seenA.add(p.alight_stop.stop_id);
    seenNames.add(np);
    deduped.push(p);
    if (deduped.length >= 12) break;
  }
  return { pairs: deduped, usedRadius, relaxed };
}

// ---------- Exported Static API matching backend/server.py ----------
export const staticApi = {
  async syncStatus() {
    await ensureCatalog();
    const operators = {};
    for (const op of OPS) {
      const m = catalog.manifest?.operators?.[op] || {};
      operators[op] = {
        status: "ready",
        synced_count: m.stops_count || 0,
        total_count: m.stops_count || 0,
        last_error: "",
        updated_at: catalog.manifest?.generated_at || "",
        stops_count: m.stops_count || 0,
        routes_count: m.routes_count || 0,
        route_stops_count: m.route_stops_count || 0,
      };
    }
    return {
      operators,
      static_mode: true,
      app_version: catalog.manifest?.app_version || null,
      generated_at: catalog.manifest?.generated_at || "",
    };
  },

  async triggerSync() {
    return { ok: true, status: await this.syncStatus() };
  },

  async places(q) {
    const query = (q || "").trim();
    if (!query) return { places: [] };
    try {
      const items = await fetchJson(
        `https://www.map.gov.hk/gs/api/v1.0.0/locationSearch?q=${encodeURIComponent(query)}`
      );
      if (!Array.isArray(items)) return { places: [] };
      const out = [];
      const seen = new Set();
      for (const it of items) {
        if (it.x == null || it.y == null) continue;
        const [lat, lng] = hk80ToWgs84(Number(it.x), Number(it.y));
        const name_tc = (it.nameZH || it.addressZH || "").trim();
        const name_en = (it.nameEN || it.addressEN || "").trim();
        const key = `${name_tc}|${lat.toFixed(4)}|${lng.toFixed(4)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          name_tc: name_tc || name_en,
          name_en: name_en || name_tc,
          district_tc: it.districtZH || "",
          district_en: it.districtEN || "",
          lat,
          lng,
        });
        if (out.length >= 8) break;
      }
      return { places: out };
    } catch {
      return { places: [] };
    }
  },

  async nearbyStops(lat, lng, radius = 300, limit = 24) {
    await ensureCatalog();
    const candidates = [];
    for (const op of OPS) {
      const sm = catalog.stopsByOp[op];
      if (!sm) continue;
      for (const s of sm.values()) {
        if (s.lat == null || s.lng == null) continue;
        if (Math.abs(s.lat - lat) > 0.01 || Math.abs(s.lng - lng) > 0.012) continue;
        const dist = haversineM(lat, lng, s.lat, s.lng);
        if (dist <= radius) {
          candidates.push({
            operator: op,
            stop_id: s.stop_id,
            name_tc: s.name_tc,
            name_en: s.name_en,
            lat: s.lat,
            lng: s.lng,
            distance_m: Math.round(dist),
          });
        }
      }
    }
    candidates.sort((a, b) => a.distance_m - b.distance_m);
    return { stops: candidates.slice(0, limit) };
  },

  async nearby(lat, lng, radius = 400, operators = [], refresh = false) {
    await ensureCatalog();
    const targetOps = operators && operators.length ? operators : OPS;
    const candidates = [];
    for (const op of targetOps) {
      const sm = catalog.stopsByOp[op];
      if (!sm) continue;
      for (const s of sm.values()) {
        if (s.lat == null || s.lng == null) continue;
        if (Math.abs(s.lat - lat) > 0.015 || Math.abs(s.lng - lng) > 0.018) continue;
        const dist = haversineM(lat, lng, s.lat, s.lng);
        if (dist <= radius) {
          candidates.push({ ...s, distance_m: Math.round(dist) });
        }
      }
    }
    candidates.sort((a, b) => a.distance_m - b.distance_m);
    const topStops = candidates.slice(0, 18);

    const etaLists = await Promise.all(
      topStops.map((s) => fetchStopEtas(s.operator, s.stop_id, refresh).catch(() => []))
    );

    const enriched = topStops.map((s, idx) => {
      const rawEtas = etaLists[idx] || [];
      const staticRoutes = catalog.stopRoutesByOp[s.operator]?.get(s.stop_id) || [];
      const staticByKey = new Map(staticRoutes.map((r) => [r.route_key, r]));
      const groups = new Map();

      for (const e of rawEtas) {
        const gkey = `${e.route_code}|${e.direction}|${e.dest_tc || e.dest_en}`;
        if (!groups.has(gkey)) {
          const sr = staticByKey.get(e.route_key);
          groups.set(gkey, {
            operator: s.operator,
            route_code: e.route_code,
            route_key: e.route_key,
            direction: e.direction,
            stop_id: s.stop_id,
            dest_tc: e.dest_tc || sr?.dest_tc || "",
            dest_en: e.dest_en || sr?.dest_en || "",
            color: e.color || sr?.extra?.color || null,
            joint_operated: Boolean(e.joint_operated),
            etas: [],
          });
        }
        const grp = groups.get(gkey);
        if (e.joint_operated) grp.joint_operated = true;
        if (grp.etas.length < 3) {
          grp.etas.push({
            eta_min: e.eta_min,
            eta_iso: e.eta_iso,
            eta_operator: e.eta_operator || s.operator,
            joint_operated: Boolean(e.joint_operated),
            platform: e.platform,
            train_length: e.train_length,
            remark_tc: e.remark_tc || "",
            remark_en: e.remark_en || "",
          });
        }
      }

      const seenCD = new Set([...groups.values()].map((g) => `${g.route_code}|${g.direction}`));
      for (const sr of staticRoutes) {
        if (!seenCD.has(`${sr.route_code}|${sr.direction}`)) {
          groups.set(`${sr.route_code}|${sr.direction}|${sr.dest_tc}`, {
            operator: s.operator,
            route_code: sr.route_code,
            route_key: sr.route_key,
            direction: sr.direction,
            stop_id: s.stop_id,
            dest_tc: sr.dest_tc,
            dest_en: sr.dest_en,
            color: sr.extra?.color || null,
            etas: [],
          });
        }
      }

      const groupedArr = [...groups.values()].sort((a, b) => {
        const am = a.etas[0]?.eta_min;
        const bm = b.etas[0]?.eta_min;
        const an = am === null || am === undefined;
        const bn = bm === null || bm === undefined;
        if (an !== bn) return an ? 1 : -1;
        if (!an && am !== bm) return am - bm;
        return a.route_code.localeCompare(b.route_code);
      });

      return { ...s, walk_min: estimateWalkMin(s.distance_m), routes: groupedArr };
    });

    return { lat, lng, radius_m: radius, stops: enriched };
  },

  async search(q, operators = []) {
    await ensureCatalog();
    const query = (q || "").trim();
    if (!query) return { routes: [], stops: [] };
    const qUp = query.toUpperCase();
    const qLow = query.toLowerCase();
    const targetOps = operators && operators.length ? operators : OPS;

    const routes = [];
    const stops = [];
    for (const op of targetOps) {
      for (const r of catalog.routesByOp[op]?.values() || []) {
        const rc = r.route_code.toUpperCase();
        const match =
          rc === qUp ||
          rc.startsWith(qUp) ||
          r.orig_tc.includes(query) ||
          r.dest_tc.includes(query) ||
          r.orig_en.toLowerCase().includes(qLow) ||
          r.dest_en.toLowerCase().includes(qLow);
        if (match) {
          const rank = rc === qUp ? 0 : rc.startsWith(qUp) ? 1 : 2;
          routes.push({ r, rank });
        }
      }
      for (const s of catalog.stopsByOp[op]?.values() || []) {
        if (s.name_tc.includes(query) || s.name_en.toLowerCase().includes(qLow)) {
          stops.push(s);
        }
      }
    }
    routes.sort((a, b) => a.rank - b.rank || a.r.route_code.length - b.r.route_code.length || a.r.route_code.localeCompare(b.r.route_code));
    return {
      routes: routes.slice(0, 40).map((x) => x.r),
      stops: stops.slice(0, 20),
    };
  },

  async routeStops(operator, routeKey) {
    return ensureRouteStopsStatic(operator.toUpperCase(), routeKey);
  },

  async routeTimetable(operator, routeKey) {
    await ensureCatalog();
    await loadTimetablesLazy();
    const op = operator.toUpperCase();
    const route = catalog.routesByOp[op]?.get(routeKey);
    return {
      operator: op,
      route_key: routeKey,
      timetable: getTimetableForRoute(op, route),
    };
  },

  async routeAllEtas(operator, routeKey, refresh = false) {
    const op = operator.toUpperCase();
    const res = await ensureRouteStopsStatic(op, routeKey);
    const route = res.route;
    const stops = res.stops || [];
    const byStop = {};
    if (!route) return { operator: op, route_key: routeKey, by_stop: byStop };

    const isKmbJoint = op === "KMB" && stops.some((s) => findJointPartner("KMB", res.route_key, s.stop_id));
    if (op === "KMB" && !isKmbJoint) {
      try {
        const data = await fetchJson(
          `https://data.etabus.gov.hk/v1/transport/kmb/route-eta/${encodeURIComponent(route.route_code)}/${encodeURIComponent(route.service_type || "1")}`
        );
        const bySeq = new Map();
        for (const it of data.data || []) {
          if (String(it.dir || "").toUpperCase() !== String(route.direction || "").toUpperCase()) continue;
          const seq = Number(it.seq || 0);
          if (!seq) continue;
          const { eta_iso, eta_min } = parseIsoEta(it.eta);
          if (!bySeq.has(seq)) bySeq.set(seq, []);
          bySeq.get(seq).push({
            operator: "KMB",
            route_code: route.route_code,
            route_key: res.route_key,
            direction: route.direction,
            eta_iso,
            eta_min,
            platform: null,
            remark_tc: it.rmk_tc || "",
            remark_en: it.rmk_en || "",
            seq: Number(it.eta_seq || 1),
          });
        }
        for (const s of stops) {
          byStop[s.stop_id] = sortEtas(bySeq.get(s.seq) || []).slice(0, 3);
        }
      } catch {
        // ignore
      }
    } else if (op === "MTR_BUS") {
      const all = await fetchMtrBusSchedule(route.route_code, null, route.direction, res.route_key, route.dest_tc, route.dest_en).catch(() => []);
      for (const e of all) {
        if (!byStop[e.stop_id]) byStop[e.stop_id] = [];
        if (byStop[e.stop_id].length < 3) byStop[e.stop_id].push(e);
      }
    } else {
      await Promise.all(
        stops.slice(0, 45).map(async (s) => {
          byStop[s.stop_id] = (await fetchRouteStopEtas(op, res.route_key, s.stop_id, refresh).catch(() => [])).slice(0, 3);
        })
      );
    }
    return { operator: op, route_key: res.route_key, by_stop: byStop };
  },

  async stopEta(operator, stopId, refresh = false) {
    await ensureCatalog();
    const op = operator.toUpperCase();
    return {
      stop: catalog.stopsByOp[op]?.get(stopId) || null,
      etas: await fetchStopEtas(op, stopId, refresh),
    };
  },

  async stopInfo(operator, stopId) {
    await ensureCatalog();
    const op = String(operator).toUpperCase();
    return { stop: catalog.stopsByOp[op]?.get(String(stopId)) || null };
  },

  async batchEta(items, refresh = false) {
    const results = await Promise.all(
      (items || []).slice(0, 30).map(async (it) => {
        const op = String(it.operator || "").toUpperCase();
        const rk = String(it.route_key || "");
        const sid = String(it.stop_id || "");
        const etas = rk ? await fetchRouteStopEtas(op, rk, sid, refresh) : await fetchStopEtas(op, sid, refresh);
        return { operator: op, route_key: rk, stop_id: sid, etas };
      })
    );
    return { results };
  },

  async transferCandidates(legs, maxWalkM = 350) {
    if (!legs || legs.length < 2) throw new Error("At least 2 legs required");
    const hydrated = [];
    for (const leg of legs) {
      const res = await ensureRouteStopsStatic(String(leg.operator).toUpperCase(), String(leg.route_key));
      if (!res.route) throw new Error(`Route not found: ${leg.operator} ${leg.route_key}`);
      hydrated.push({
        operator: String(leg.operator).toUpperCase(),
        route_key: res.route_key,
        route: res.route,
        stops: res.stops,
        board_stop_id: leg.board_stop_id || null,
      });
    }

    const segments = [];
    let inferredBoardId = null;
    for (let i = 0; i < hydrated.length - 1; i++) {
      const a = hydrated[i];
      const b = hydrated[i + 1];
      const stopsA = a.stops.filter((s) => s.lat != null && s.lng != null);
      const stopsB = b.stops.filter((s) => s.lat != null && s.lng != null);
      const effBoard = a.board_stop_id || inferredBoardId;
      const boardSeqA = effBoard ? stopsA.find((s) => s.stop_id === String(effBoard))?.seq ?? null : null;
      const eligibleA = boardSeqA !== null ? stopsA.filter((s) => s.seq > boardSeqA) : stopsA.length > 1 ? stopsA.slice(1) : stopsA;
      const eligibleB = stopsB.length > 1 ? stopsB.slice(0, -1) : stopsB;

      const { pairs, usedRadius, relaxed } = matchStopPairs(eligibleA, eligibleB, maxWalkM, stopsA, boardSeqA, a.operator);
      inferredBoardId = pairs[0]?.board_stop?.stop_id || null;
      segments.push({
        from_leg_index: i,
        to_leg_index: i + 1,
        from_route: a.route,
        to_route: b.route,
        search_radius_m: usedRadius,
        relaxed_radius: relaxed,
        candidates: pairs,
      });
    }

    return {
      legs: hydrated.map((h) => ({ operator: h.operator, route_key: h.route_key, route: h.route, stops: h.stops })),
      segments,
    };
  },

  async transferEvaluate(legs, transfers, mode = "before_boarding", refresh = false) {
    await ensureCatalog();
    const nowMs = Date.now();
    const [legEtas] = await Promise.all([
      Promise.all(
        legs.map((leg, idx) => {
          const isOnBoardFirst = idx === 0 && mode === "on_board";
          const qStop = isOnBoardFirst ? leg.alight_stop_id : leg.board_stop_id;
          const qSeq = isOnBoardFirst ? leg.alight_stop_seq ?? null : leg.board_stop_seq ?? null;
          return fetchRouteStopEtas(
            String(leg.operator).toUpperCase(),
            String(leg.route_key),
            String(qStop),
            refresh,
            false,
            true,
            qSeq
          ).catch(() => []);
        })
      ),
      loadTimetablesLazy(),
    ]);

    const parsedByLeg = legEtas.map((list) =>
      list
        .map((e) => {
          const ms = e.eta_iso ? Date.parse(e.eta_iso) : e.eta_min != null ? nowMs + e.eta_min * 60000 : NaN;
          return Number.isNaN(ms) || ms < nowMs - 30000 ? null : { ms, eta: e };
        })
        .filter(Boolean)
        .sort((a, b) => a.ms - b.ms)
    );

    const isDirect = legs.length === 1;
    let leg0Options = parsedByLeg[0].slice(0, 3).map((x) => ({ ...x, estimated: false }));
    if (mode === "on_board") {
      const estRem = Number(legs[0]?.onboard_est_remaining_min || 0);
      if (estRem > 0) {
        const minPlausible = estRem >= 5 ? Math.max(2, estRem * 0.55) : 0;
        const filtered = parsedByLeg[0].filter((x) => (x.ms - nowMs) / 60000 >= minPlausible);
        if (filtered.length) {
          leg0Options = filtered.slice(0, 3).map((x) => ({ ...x, estimated: false }));
        } else {
          leg0Options = [
            {
              ms: nowMs + estRem * 60000,
              eta: { platform: null, remark_tc: "", remark_en: "" },
              estimated: true,
            },
          ];
        }
      }
    }

    const effectiveLegs = legs.map((leg) => {
      const op = String(leg.operator || "").toUpperCase();
      if (op === "MTR" && !leg.manual_ride && leg.board_stop_id && leg.alight_stop_id) {
        const sids = catalog.routeStopsByOp.MTR.get(String(leg.route_key)) || [];
        const bIdx = sids.indexOf(String(leg.board_stop_id));
        const aIdx = sids.indexOf(String(leg.alight_stop_id), bIdx >= 0 ? bIdx + 1 : 0);
        if (bIdx >= 0 && aIdx > bIdx) {
          const segStops = sids
            .slice(bIdx, aIdx + 1)
            .map((sid) => catalog.stopsByOp.MTR.get(sid))
            .filter(Boolean);
          if (segStops.length >= 2) {
            return { ...leg, ride_min: estimateSegmentedRideMin(segStops, "MTR") };
          }
        }
      }
      return leg;
    });

    const journeys = leg0Options.map(({ ms: dt0, eta: eta0, estimated: leg0IsEst }, optIdx) => {
      const ride0 = Number(effectiveLegs[0].ride_min || 0);
      const hasLeg0Alight = !isDirect || (Boolean(effectiveLegs[0].alight_stop_id) && ride0 > 0);
      const board0Ms = mode === "on_board" ? null : dt0;
      let prevAlightMs = mode === "on_board" ? dt0 : hasLeg0Alight ? dt0 + ride0 * 60000 : null;

      const timelineLegs = [
        {
          leg_index: 0,
          operator: legs[0].operator,
          route_key: legs[0].route_key,
          board_eta_iso: board0Ms ? new Date(board0Ms).toISOString() : null,
          board_in_min: board0Ms ? Math.max(0, Math.round((board0Ms - nowMs) / 60000)) : null,
          alight_eta_iso: prevAlightMs ? new Date(prevAlightMs).toISOString() : null,
          alight_in_min: prevAlightMs ? Math.max(0, Math.round((prevAlightMs - nowMs) / 60000)) : null,
          ride_min: mode === "before_boarding" && hasLeg0Alight ? ride0 : null,
          platform: eta0.platform || null,
          remark_tc: eta0.remark_tc || "",
          remark_en: eta0.remark_en || "",
          eta_operator: eta0.eta_operator || legs[0].operator,
          joint_operated: Boolean(eta0.joint_operated),
          estimated: leg0IsEst,
        },
      ];

      const transferResults = [];
      let totalWait = 0;
      let allConnected = true;
      let hasEstimated = leg0IsEst;

      for (let k = 1; k < legs.length; k++) {
        const walkMin = Math.max(0, Number(transfers[k - 1]?.walk_min || 0));
        const walkDist = transfers[k - 1]?.walk_distance_m ?? null;
        const readyMs = prevAlightMs + walkMin * 60000;
        const nextList = parsedByLeg[k];
        const catchable = nextList.filter((x) => x.ms >= readyMs);
        const missed = nextList.filter((x) => x.ms < readyMs);
        let missedBy = null;
        if (missed.length) {
          const diffM = Math.round((readyMs - missed[missed.length - 1].ms) / 60000);
          if (diffM >= 0 && diffM <= 10) missedBy = diffM === 0 ? 1 : diffM;
        }

        if (catchable.length) {
          const caught = catchable[0];
          const waitMin = Math.max(0, Math.round((caught.ms - readyMs) / 60000));
          totalWait += waitMin;
          const status = waitMin <= 1 ? "tight" : waitMin <= 6 ? "smooth" : "wait";
          const backupWait = catchable.length >= 2 ? Math.max(0, Math.round((catchable[1].ms - readyMs) / 60000)) : null;
          const backupIso = catchable.length >= 2 ? new Date(catchable[1].ms).toISOString() : null;

          transferResults.push({
            from_leg_index: k - 1,
            to_leg_index: k,
            walk_min: walkMin,
            walk_distance_m: walkDist,
            ready_iso: new Date(readyMs).toISOString(),
            caught_eta_iso: new Date(caught.ms).toISOString(),
            wait_min: waitMin,
            backup_wait_min: backupWait,
            backup_eta_iso: backupIso,
            missed_by_min: missedBy,
            status,
            caught_operator: caught.eta.eta_operator || legs[k].operator,
            joint_operated: Boolean(caught.eta.joint_operated),
            estimated: false,
            estimate_source: null,
            headway_min: null,
            last_official_eta_iso: null,
            last_bus: null,
          });

          const rideK = Number(effectiveLegs[k].ride_min || 0);
          const hasFinalAlight = Boolean(effectiveLegs[k].alight_stop_id) && rideK > 0;
          const shouldCalcAlight = k < effectiveLegs.length - 1 || hasFinalAlight;
          const alightNextMs = shouldCalcAlight ? caught.ms + rideK * 60000 : null;
          timelineLegs.push({
            leg_index: k,
            operator: legs[k].operator,
            route_key: legs[k].route_key,
            board_eta_iso: new Date(caught.ms).toISOString(),
            board_in_min: Math.max(0, Math.round((caught.ms - nowMs) / 60000)),
            alight_eta_iso: alightNextMs ? new Date(alightNextMs).toISOString() : null,
            alight_in_min: alightNextMs ? Math.max(0, Math.round((alightNextMs - nowMs) / 60000)) : null,
            ride_min: shouldCalcAlight ? rideK : null,
            platform: caught.eta.platform || null,
            remark_tc: caught.eta.remark_tc || "",
            remark_en: caught.eta.remark_en || "",
            eta_operator: caught.eta.eta_operator || legs[k].operator,
            joint_operated: Boolean(caught.eta.joint_operated),
            estimated: false,
          });
          prevAlightMs = alightNextMs || caught.ms;
          continue;
        }

        // Beyond live ETA window -> project from live headway or official TD timetable, or warn after last bus
        const lastLiveMs = nextList.length ? nextList[nextList.length - 1].ms : null;
        const lastLiveIso = lastLiveMs ? new Date(lastLiveMs).toISOString() : null;
        const legOp = String(legs[k].operator || "").toUpperCase();
        const legRoute = catalog.routesByOp[legOp]?.get(String(legs[k].route_key));
        const tt = getTimetableForRoute(legOp, legRoute);
        const schedInfo = lookupScheduleHeadway(tt, readyMs);

        if (schedInfo.before_first_bus || schedInfo.after_last_bus) {
          allConnected = false;
          const isBeforeFirst = Boolean(schedInfo.before_first_bus);
          transferResults.push({
            from_leg_index: k - 1,
            to_leg_index: k,
            walk_min: walkMin,
            walk_distance_m: walkDist,
            ready_iso: new Date(readyMs).toISOString(),
            caught_eta_iso: null,
            wait_min: null,
            backup_wait_min: null,
            backup_eta_iso: null,
            missed_by_min: missedBy,
            status: isBeforeFirst ? "before_first_bus" : "after_last_bus",
            estimated: false,
            estimate_source: "official_timetable",
            headway_min: null,
            last_official_eta_iso: lastLiveIso,
            first_bus: schedInfo.first_bus,
            last_bus: schedInfo.last_bus,
          });
          timelineLegs.push({
            leg_index: k,
            operator: legs[k].operator,
            route_key: legs[k].route_key,
            board_eta_iso: null,
            board_in_min: null,
            alight_eta_iso: null,
            alight_in_min: null,
            ride_min: null,
            platform: null,
            remark_tc: "",
            remark_en: "",
            estimated: false,
          });
          break;
        }

        const gaps = [];
        for (let gi = 0; gi < nextList.length - 1; gi++) {
          const dm = (nextList[gi + 1].ms - nextList[gi].ms) / 60000;
          if (dm >= 2 && dm <= 120) gaps.push(dm);
        }
        const liveHw = gaps.length ? Math.max(2, Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length)) : null;

        let projMs = null;
        let usedHw = null;
        let estSource = null;

        if (liveHw && lastLiveMs) {
          const steps = Math.max(1, Math.ceil((readyMs - lastLiveMs) / (liveHw * 60000)));
          projMs = lastLiveMs + steps * liveHw * 60000;
          usedHw = liveHw;
          estSource = "live_headway";
        } else if (schedInfo.headway_min) {
          usedHw = schedInfo.headway_min;
          estSource = "official_timetable";
          if (lastLiveMs) {
            const steps = Math.max(1, Math.ceil((readyMs - lastLiveMs) / (usedHw * 60000)));
            projMs = lastLiveMs + steps * usedHw * 60000;
          } else {
            projMs = readyMs + Math.max(1, Math.round(usedHw / 2)) * 60000;
          }
        }

        if (projMs && usedHw) {
          hasEstimated = true;
          const waitMin = Math.max(0, Math.round((projMs - readyMs) / 60000));
          totalWait += waitMin;
          transferResults.push({
            from_leg_index: k - 1,
            to_leg_index: k,
            walk_min: walkMin,
            walk_distance_m: walkDist,
            ready_iso: new Date(readyMs).toISOString(),
            caught_eta_iso: new Date(projMs).toISOString(),
            wait_min: waitMin,
            backup_wait_min: waitMin + usedHw,
            backup_eta_iso: new Date(projMs + usedHw * 60000).toISOString(),
            missed_by_min: missedBy,
            status: "estimated",
            estimated: true,
            estimate_source: estSource,
            headway_min: usedHw,
            last_official_eta_iso: lastLiveIso,
            last_bus: schedInfo.last_bus,
          });
          const rideK = Number(effectiveLegs[k].ride_min || 0);
          const hasFinalAlight = Boolean(effectiveLegs[k].alight_stop_id) && rideK > 0;
          const shouldCalcAlight = k < effectiveLegs.length - 1 || hasFinalAlight;
          const alightNextMs = shouldCalcAlight ? projMs + rideK * 60000 : null;
          timelineLegs.push({
            leg_index: k,
            operator: legs[k].operator,
            route_key: legs[k].route_key,
            board_eta_iso: new Date(projMs).toISOString(),
            board_in_min: Math.max(0, Math.round((projMs - nowMs) / 60000)),
            alight_eta_iso: alightNextMs ? new Date(alightNextMs).toISOString() : null,
            alight_in_min: alightNextMs ? Math.max(0, Math.round((alightNextMs - nowMs) / 60000)) : null,
            ride_min: shouldCalcAlight ? rideK : null,
            platform: null,
            remark_tc: "",
            remark_en: "",
            estimated: true,
          });
          prevAlightMs = alightNextMs || projMs;
        } else {
          allConnected = false;
          transferResults.push({
            from_leg_index: k - 1,
            to_leg_index: k,
            walk_min: walkMin,
            walk_distance_m: walkDist,
            ready_iso: new Date(readyMs).toISOString(),
            caught_eta_iso: null,
            wait_min: null,
            backup_wait_min: null,
            backup_eta_iso: null,
            missed_by_min: missedBy,
            status: "no_eta",
            estimated: false,
            estimate_source: null,
            headway_min: null,
            last_official_eta_iso: lastLiveIso,
            last_bus: schedInfo.last_bus,
          });
          timelineLegs.push({
            leg_index: k,
            operator: legs[k].operator,
            route_key: legs[k].route_key,
            board_eta_iso: null,
            board_in_min: null,
            alight_eta_iso: null,
            alight_in_min: null,
            ride_min: null,
            platform: null,
            remark_tc: "",
            remark_en: "",
            estimated: false,
          });
          break;
        }
      }

      let finalAlightIso = null;
      let totalJourneyMin = null;
      if (allConnected && timelineLegs.length === legs.length) {
        const lastInfo = timelineLegs[timelineLegs.length - 1];
        if (lastInfo?.alight_eta_iso) {
          finalAlightIso = lastInfo.alight_eta_iso;
          const finalMs = Date.parse(finalAlightIso);
          const refStartMs = mode === "before_boarding" && board0Ms ? board0Ms : nowMs;
          if (!Number.isNaN(finalMs)) {
            const diffMin = Math.round((finalMs - refStartMs) / 60000);
            totalJourneyMin = isDirect && mode === "on_board" ? Math.max(0, diffMin) : Math.max(1, diffMin);
          }
        }
      }

      return {
        option_index: optIdx,
        is_direct: isDirect,
        all_connected: allConnected,
        has_estimated: hasEstimated,
        total_transfer_wait_min: isDirect ? null : allConnected ? totalWait : null,
        final_alight_eta_iso: finalAlightIso,
        total_journey_min: totalJourneyMin,
        legs: timelineLegs,
        transfers: transferResults,
      };
    });

    return { generated_at: new Date(nowMs).toISOString(), mode, leg_etas: legEtas, journeys };
  },

  async listBookmarkGroups() {
    return { groups: loadBmStore().groups };
  },

  async createBookmarkGroup(name, icon = "star") {
    const store = loadBmStore();
    const g = {
      id: store.nextGroupId++,
      name: name.trim(),
      icon,
      sort_order: store.groups.length,
      created_at: new Date().toISOString(),
      bookmarks: [],
    };
    store.groups.push(g);
    saveBmStore(store);
    return g;
  },

  async updateBookmarkGroup(id, payload) {
    const store = loadBmStore();
    const g = store.groups.find((x) => x.id === id);
    if (!g) throw new Error("Group not found");
    if (payload.name) g.name = payload.name.trim();
    if (payload.icon) g.icon = payload.icon;
    saveBmStore(store);
    return { ok: true };
  },

  async deleteBookmarkGroup(id) {
    const store = loadBmStore();
    store.groups = store.groups.filter((x) => x.id !== id);
    saveBmStore(store);
    return { ok: true };
  },

  async createBookmark(groupId, kind, title, payload) {
    const store = loadBmStore();
    const g = store.groups.find((x) => x.id === groupId) || store.groups[0];
    if (!g) throw new Error("No bookmark group");
    const bm = {
      id: store.nextBmId++,
      group_id: g.id,
      kind,
      title: title.trim(),
      payload,
      sort_order: g.bookmarks.length,
      created_at: new Date().toISOString(),
    };
    g.bookmarks.push(bm);
    saveBmStore(store);
    return bm;
  },

  async deleteBookmark(id) {
    const store = loadBmStore();
    for (const g of store.groups) {
      g.bookmarks = (g.bookmarks || []).filter((b) => b.id !== id);
    }
    saveBmStore(store);
    return { ok: true };
  },

  async reorderBookmarks(groupId, bookmarkIds) {
    const store = loadBmStore();
    const g = store.groups.find((x) => x.id === groupId);
    if (!g) throw new Error("Group not found");
    const byId = new Map((g.bookmarks || []).map((b) => [b.id, b]));
    const reordered = [];
    for (const rawId of bookmarkIds || []) {
      const bm = byId.get(Number(rawId));
      if (bm) {
        bm.sort_order = reordered.length;
        reordered.push(bm);
        byId.delete(bm.id);
      }
    }
    for (const rest of byId.values()) {
      rest.sort_order = reordered.length;
      reordered.push(rest);
    }
    g.bookmarks = reordered;
    saveBmStore(store);
    return { ok: true };
  },

  async exportBookmarks() {
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      groups: loadBmStore().groups,
    };
  },

  async importBookmarks(data, replace = false) {
    const groups = data?.groups;
    if (!Array.isArray(groups)) throw new Error("Invalid bookmark JSON: missing 'groups'");
    const store = loadBmStore();
    if (replace) store.groups = [];
    let importedGroups = 0;
    let importedBookmarks = 0;
    const now = new Date().toISOString();
    for (const g of groups) {
      const name = String(g.name || "").trim() || "未命名分組";
      let target = !replace ? store.groups.find((x) => x.name === name) : null;
      if (!target) {
        target = {
          id: store.nextGroupId++,
          name,
          icon: g.icon || "star",
          sort_order: store.groups.length,
          created_at: now,
          bookmarks: [],
        };
        store.groups.push(target);
        importedGroups++;
      }
      for (const b of g.bookmarks || []) {
        if (!["stop_route", "transfer"].includes(b.kind)) continue;
        target.bookmarks.push({
          id: store.nextBmId++,
          group_id: target.id,
          kind: b.kind,
          title: String(b.title || "未命名收藏"),
          payload: b.payload || {},
          sort_order: target.bookmarks.length,
          created_at: now,
        });
        importedBookmarks++;
      }
    }
    saveBmStore(store);
    return { ok: true, imported_groups: importedGroups, imported_bookmarks: importedBookmarks, groups: store.groups };
  },
};
