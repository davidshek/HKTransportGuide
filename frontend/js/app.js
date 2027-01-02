import { api } from "./api.js";
import { t } from "./i18n.js";
import { icon } from "./icons.js";
import { persistTransferDraft, savePref, state } from "./state.js";
import { refreshBookmarksInPlace, renderBookmarks } from "./views/bookmarks.js";
import { refreshNearbyInPlace, renderNearby } from "./views/nearby.js";
import { renderSearch } from "./views/search.js";
import { refreshTransfersInPlace, renderTransfers } from "./views/transfers.js";

const AUTO_REFRESH_SEC = 60;
const AUTO_GPS_RESUME_MS = 120000;
let isRefreshing = false;
let hiddenAt = null;
let autoGpsInFlight = false;

function tryAutoLocateNearby() {
  if (autoGpsInFlight || !navigator.geolocation) return;
  autoGpsInFlight = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      autoGpsInFlight = false;
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const prev = state.location || {};
      const movedEnough =
        prev.lat == null ||
        prev.lng == null ||
        Math.hypot((lat - prev.lat) * 111320, (lng - prev.lng) * 111320 * Math.cos((lat * Math.PI) / 180)) > 40 ||
        prev.name_tc !== "目前位置 (GPS)";
      state.location = {
        name_tc: "目前位置 (GPS)",
        name_en: "Current Location (GPS)",
        lat,
        lng,
      };
      savePref("location", state.location);
      if (state.tab === "nearby" && movedEnough) {
        refreshNearbyInPlace(mainEl, { updateHeader: true });
      }
    },
    () => {
      autoGpsInFlight = false;
      // Silent fallback on denied permission or non-HTTPS LAN
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 }
  );
}

const mainEl = document.getElementById("app-main");
const titleEl = document.getElementById("app-title");
const syncBadgeEl = document.getElementById("sync-badge");
const btnRefresh = document.getElementById("btn-refresh");
const refreshIcon = document.getElementById("refresh-icon");
const countdownEl = document.getElementById("refresh-countdown");
const btnLang = document.getElementById("btn-lang");
const btnTheme = document.getElementById("btn-theme");

function applyTheme() {
  document.documentElement.setAttribute("data-theme", state.theme);
  btnTheme.innerHTML = icon(state.theme === "dark" ? "sun" : "moon", 14);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", state.theme === "dark" ? "#111110" : "#f7f6f2");
}

function applyLangChrome() {
  document.documentElement.lang = state.lang === "en" ? "en" : "zh-Hant";
  titleEl.textContent = t("app_title");
  btnLang.textContent = state.lang === "en" ? "繁" : "EN";
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
}

function updateNavActive() {
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.tab);
  });
}

function isUserInteracting() {
  const modal = document.getElementById("modal-root");
  if (modal && !modal.classList.contains("hidden")) return true;
  const active = document.activeElement;
  if (!active) return false;
  const tag = active.tagName;
  return tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
}

async function renderCurrentView(forceRefresh = false) {
  updateNavActive();
  if (forceRefresh) {
    refreshIcon.classList.add("spinning");
    state.countdown = AUTO_REFRESH_SEC;
    countdownEl.textContent = `${AUTO_REFRESH_SEC}s`;
  }
  try {
    if (state.tab === "nearby") {
      await renderNearby(mainEl, { forceRefresh });
    } else if (state.tab === "bookmarks") {
      await renderBookmarks(mainEl, { forceRefresh });
    } else if (state.tab === "transfers") {
      await renderTransfers(mainEl, { forceRefresh });
    } else if (state.tab === "search") {
      renderSearch(mainEl);
    }
  } finally {
    refreshIcon.classList.remove("spinning");
  }
}

async function refreshCurrentViewSilent() {
  if (isRefreshing || state.tab === "search") return;
  isRefreshing = true;
  refreshIcon.classList.add("spinning");
  state.countdown = AUTO_REFRESH_SEC;
  countdownEl.textContent = `${AUTO_REFRESH_SEC}s`;
  try {
    if (state.tab === "nearby") {
      await refreshNearbyInPlace(mainEl);
    } else if (state.tab === "bookmarks") {
      await refreshBookmarksInPlace(mainEl);
    } else if (state.tab === "transfers") {
      await refreshTransfersInPlace(mainEl);
    }
  } finally {
    isRefreshing = false;
    refreshIcon.classList.remove("spinning");
  }
}

async function pollSyncStatus() {
  try {
    const res = await api.syncStatus();
    const ops = res.operators || {};
    const keys = Object.keys(ops);
    const indexing = keys.filter((k) => ["syncing", "syncing_routes", "routes_ready", "indexing"].includes(ops[k].status));
    const totalStops = keys.reduce((acc, k) => acc + (ops[k].stops_count || 0), 0);

    if (!keys.length || indexing.length > 0) {
      syncBadgeEl.classList.add("syncing");
      const detail = indexing
        .map((k) => {
          const o = ops[k];
          return o.total_count > 0 ? `${k} ${o.synced_count}/${o.total_count}` : k;
        })
        .slice(0, 2)
        .join(", ");
      syncBadgeEl.innerHTML = `<span class="dot"></span>${t("sync_indexing")}${detail ? ` (${detail})` : ""} · ${totalStops} 站`;
      setTimeout(pollSyncStatus, 4000);
    } else {
      syncBadgeEl.classList.remove("syncing");
      syncBadgeEl.innerHTML = `<span class="dot"></span>${t("sync_ready")} · ${totalStops.toLocaleString()} 站`;
    }
  } catch {
    syncBadgeEl.innerHTML = `<span class="dot"></span>${t("sync_syncing")}`;
    setTimeout(pollSyncStatus, 5000);
  }
}

// Navigation & Chrome listeners
document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.onclick = () => {
    state.tab = btn.dataset.tab;
    if (state.tab === "transfers" && state.transfer.evaluation) {
      state.transfer.setupCollapsed = true;
    }
    renderCurrentView(false);
  };
});

btnRefresh.onclick = () => refreshCurrentViewSilent();

btnLang.onclick = () => {
  state.lang = state.lang === "tc" ? "en" : "tc";
  savePref("lang", state.lang);
  applyLangChrome();
  pollSyncStatus();
  renderCurrentView(false);
};

btnTheme.onclick = () => {
  state.theme = state.theme === "dark" ? "light" : "dark";
  savePref("theme", state.theme);
  applyTheme();
};

// Cross-view events
window.addEventListener("hktg:switch-tab", (e) => {
  state.tab = e.detail;
  renderCurrentView(false);
});

window.addEventListener("hktg:bookmarks-changed", () => {
  if (state.tab === "bookmarks") renderCurrentView(false);
});

window.addEventListener("hktg:start-transfer", (e) => {
  const { operator, route_key, route, stops, board_stop_id } = e.detail;
  const list = stops || [];
  const boardId = board_stop_id || list[0]?.stop_id || "";
  const lastStop = list.length > 1 ? list[list.length - 1] : null;
  const alightId = lastStop && lastStop.stop_id !== boardId ? lastStop.stop_id : "";
  state.transfer.legs = [
    {
      operator,
      route_key,
      route,
      stops: list,
      board_stop_id: boardId,
      alight_stop_id: alightId,
      ride_min: 15,
      _rideTouched: false,
    },
  ];
  state.transfer.candidates = null;
  state.transfer.evaluation = null;
  state.transfer.setupCollapsed = false;
  persistTransferDraft();
  state.tab = "transfers";
  renderCurrentView(false);
});

window.addEventListener("hktg:load-transfer-bookmark", (e) => {
  const p = e.detail;
  state.transfer.mode = p.mode || "before_boarding";
  state.transfer.legs = (p.legs || []).map((l) => ({
    operator: l.operator,
    route_key: l.route_key,
    route: {
      route_code: l.route_code,
      dest_tc: l.dest_tc,
      dest_en: l.dest_en,
      orig_tc: "",
      orig_en: "",
      extra: { color: l.color },
    },
    stops: [],
    board_stop_id: l.board_stop_id || "",
    alight_stop_id: l.alight_stop_id || "",
    _savedAlightStopId: l.alight_stop_id || "",
    _savedBoardStopId: l.board_stop_id || "",
    ride_min: l.ride_min || 10,
    _rideTouched: l.operator !== "MTR" || Boolean(l.manual_ride),
    _rideFromMemory: Boolean(l.manual_ride),
  }));
  state.transfer.selectedPairs = {};
  state.transfer.walkOverrides = {};
  (p.transfers || []).forEach((tSeg, idx) => {
    state.transfer.walkOverrides[idx] = tSeg.walk_min;
  });
  state.transfer.candidates = null;
  state.transfer.evaluation = null;
  state.transfer.setupCollapsed = true;
  persistTransferDraft();
  state.tab = "transfers";
  renderCurrentView(true);
});

// 60-second silent in-place auto-refresh (pauses when hidden, on Search, or while user is interacting)
setInterval(() => {
  if (document.hidden) return;
  if (state.tab === "search") return;
  if (isUserInteracting()) return;
  state.countdown -= 1;
  if (state.countdown <= 0) {
    state.countdown = AUTO_REFRESH_SEC;
    refreshCurrentViewSilent();
  }
  countdownEl.textContent = `${state.countdown}s`;
}, 1000);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const awayMs = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = null;
  if (awayMs >= AUTO_GPS_RESUME_MS && state.tab === "nearby" && !isUserInteracting()) {
    tryAutoLocateNearby();
    return;
  }
  if (awayMs >= 15000 && state.tab !== "search" && !isUserInteracting()) {
    refreshCurrentViewSilent();
  }
});

// Register PWA Service Worker (relative path supports GitHub Pages subpaths)
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

applyTheme();
applyLangChrome();
pollSyncStatus();
renderCurrentView(false).then(() => {
  tryAutoLocateNearby();
});
