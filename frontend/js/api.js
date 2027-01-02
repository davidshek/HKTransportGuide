import { staticApi } from "./static_engine.js";

let modePromise = null;
let useStatic = null;

async function detectMode() {
  if (useStatic !== null) return useStatic;
  if (modePromise) return modePromise;

  modePromise = (async () => {
    // Hosted on GitHub Pages (or static host): skip /api/health probe delay
    if (window.location.hostname.endsWith(".github.io")) {
      useStatic = true;
      return true;
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const res = await fetch("./api/health", { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok && (res.headers.get("content-type") || "").includes("application/json")) {
        useStatic = false;
        return false;
      }
    } catch {
      // fallback to static mode
    }
    useStatic = true;
    return true;
  })();

  return modePromise;
}

async function req(url, opts = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

const serverApi = {
  syncStatus: () => req("./api/sync/status"),
  triggerSync: (force = false) =>
    req("./api/sync/trigger", { method: "POST", body: JSON.stringify({ force }) }),
  nearby: (lat, lng, radius, operators, refresh = false) => {
    const p = new URLSearchParams({
      lat: String(lat),
      lng: String(lng),
      radius: String(radius),
      refresh: refresh ? "1" : "0",
    });
    if (operators && operators.length) p.set("operators", operators.join(","));
    return req(`./api/nearby?${p.toString()}`);
  },
  nearbyStops: (lat, lng, radius = 300, limit = 24) => {
    const p = new URLSearchParams({
      lat: String(lat),
      lng: String(lng),
      radius: String(radius),
      limit: String(limit),
    });
    return req(`./api/nearby/stops?${p.toString()}`);
  },
  places: (q) => req(`./api/places?q=${encodeURIComponent(q)}`),
  search: (q, operators = []) => {
    const p = new URLSearchParams({ q });
    if (operators.length) p.set("operators", operators.join(","));
    return req(`./api/search?${p.toString()}`);
  },
  routeStops: (operator, routeKey) =>
    req(`./api/routes/${encodeURIComponent(operator)}/${encodeURIComponent(routeKey)}/stops`),
  routeTimetable: (operator, routeKey) =>
    req(`./api/routes/${encodeURIComponent(operator)}/${encodeURIComponent(routeKey)}/timetable`),
  routeAllEtas: (operator, routeKey, refresh = false) =>
    req(`./api/routes/${encodeURIComponent(operator)}/${encodeURIComponent(routeKey)}/etas?refresh=${refresh ? "1" : "0"}`),
  stopEta: (operator, stopId, refresh = false) =>
    req(`./api/eta/stop/${encodeURIComponent(operator)}/${encodeURIComponent(stopId)}?refresh=${refresh ? "1" : "0"}`),
  stopInfo: (operator, stopId) =>
    req(`./api/stops/${encodeURIComponent(operator)}/${encodeURIComponent(stopId)}`),
  batchEta: (items, refresh = false) =>
    req("./api/eta/batch", { method: "POST", body: JSON.stringify({ items, refresh }) }),
  transferCandidates: (legs, maxWalkM = 350) =>
    req("./api/transfers/candidates", {
      method: "POST",
      body: JSON.stringify({ legs, max_walk_m: maxWalkM }),
    }),
  transferEvaluate: (legs, transfers, mode = "before_boarding", refresh = false) =>
    req("./api/transfers/evaluate", {
      method: "POST",
      body: JSON.stringify({ legs, transfers, mode, refresh }),
    }),
  listBookmarkGroups: () => req("./api/bookmarks/groups"),
  createBookmarkGroup: (name, icon = "star") =>
    req("./api/bookmarks/groups", { method: "POST", body: JSON.stringify({ name, icon }) }),
  updateBookmarkGroup: (id, payload) =>
    req(`./api/bookmarks/groups/${id}`, { method: "PATCH", body: JSON.stringify(payload) }),
  deleteBookmarkGroup: (id) =>
    req(`./api/bookmarks/groups/${id}`, { method: "DELETE" }),
  createBookmark: (groupId, kind, title, payload) =>
    req("./api/bookmarks", {
      method: "POST",
      body: JSON.stringify({ group_id: groupId, kind, title, payload }),
    }),
  deleteBookmark: (id) =>
    req(`./api/bookmarks/${id}`, { method: "DELETE" }),
  reorderBookmarks: (groupId, bookmarkIds) =>
    req(`./api/bookmarks/groups/${groupId}/reorder`, {
      method: "POST",
      body: JSON.stringify({ bookmark_ids: bookmarkIds }),
    }),
  exportBookmarks: () => req("./api/bookmarks/export"),
  importBookmarks: (data, replace = false) =>
    req("./api/bookmarks/import", { method: "POST", body: JSON.stringify({ data, replace }) }),
};

export const api = new Proxy(serverApi, {
  get(target, prop) {
    if (typeof target[prop] !== "function") return target[prop];
    return async (...args) => {
      const isStatic = await detectMode();
      return (isStatic ? staticApi : target)[prop](...args);
    };
  },
});
