import { api } from "./api.js";
import { t } from "./i18n.js";
import { icon } from "./icons.js";
import { persistTransferDraft, savePref, state } from "./state.js";
import { closeModal, esc, openModal, showToast } from "./ui.js";
import { APP_VERSION } from "./version.js";
import { refreshBookmarksInPlace, renderBookmarks } from "./views/bookmarks.js";
import { refreshNearbyInPlace, renderNearby } from "./views/nearby.js";
import { renderSearch } from "./views/search.js";
import { refreshTransfersInPlace, renderTransfers } from "./views/transfers.js";

const AUTO_REFRESH_SEC = 60;
const AUTO_GPS_RESUME_MS = 120000;
const VERSION_CHECK_INTERVAL_MS = 120000;
let isRefreshing = false;
let hiddenAt = null;
let autoGpsInFlight = false;
let lastVersionCheckMs = 0;
let versionInfo = {
  remoteVersion: null,
  generatedAt: "",
  totalStops: 0,
  staticMode: false,
};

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
const btnVersion = document.getElementById("btn-version");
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

function formatHkDateTime(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const hk = new Date(d.getTime() + 8 * 3600000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${hk.getUTCFullYear()}-${pad(hk.getUTCMonth() + 1)}-${pad(hk.getUTCDate())} ${pad(hk.getUTCHours())}:${pad(hk.getUTCMinutes())}`;
}

function renderVersionPill() {
  if (!btnVersion) return;
  const hasUpdate = Boolean(versionInfo.remoteVersion && versionInfo.remoteVersion !== APP_VERSION);
  btnVersion.classList.toggle("has-update", hasUpdate);
  btnVersion.innerHTML = `v${esc(APP_VERSION)}${hasUpdate ? `<span class="ver-dot" aria-hidden="true"></span>` : ""}`;
  btnVersion.title = hasUpdate
    ? `${t("ver_new_available")}: v${versionInfo.remoteVersion}`
    : `${t("ver_modal_title")} (v${APP_VERSION})`;
}

async function checkRemoteVersion(force = false) {
  const now = Date.now();
  if (!force && now - lastVersionCheckMs < VERSION_CHECK_INTERVAL_MS) return versionInfo;
  lastVersionCheckMs = now;
  try {
    const resp = await fetch(`./static-data/manifest.json?t=${now}`, { cache: "no-store" });
    if (resp.ok) {
      const m = await resp.json();
      if (m && typeof m === "object") {
        if (m.app_version) versionInfo.remoteVersion = String(m.app_version);
        if (m.generated_at) versionInfo.generatedAt = String(m.generated_at);
        const ops = m.operators || {};
        const count = Object.values(ops).reduce((acc, o) => acc + Number(o?.stops_count || 0), 0);
        if (count > 0) versionInfo.totalStops = count;
        versionInfo.staticMode = true;
        renderVersionPill();
        return versionInfo;
      }
    }
  } catch {
    // Fallback to API sync status (local Python server mode)
  }
  try {
    const st = await api.syncStatus();
    if (st?.app_version) versionInfo.remoteVersion = String(st.app_version);
    if (st?.generated_at) versionInfo.generatedAt = String(st.generated_at);
    renderVersionPill();
  } catch {
    // ignore
  }
  return versionInfo;
}

async function forceRefreshApp() {
  showToast(t("ver_updating"));
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    // continue reload even if cache clearing partially fails
  }
  const url = new URL(window.location.href);
  url.searchParams.set("_v", String(Date.now()));
  window.location.replace(url.toString());
}

function openVersionModal() {
  const renderSheetHtml = () => {
    const hasUpdate = Boolean(versionInfo.remoteVersion && versionInfo.remoteVersion !== APP_VERSION);
    const remoteText = versionInfo.remoteVersion ? `v${versionInfo.remoteVersion}` : t("ver_unknown");
    return `
      <div class="row-between mb-8">
        <div class="fw-700" style="font-size:15px">${esc(t("ver_modal_title"))}</div>
        <button type="button" class="btn-icon" id="ver-modal-close" aria-label="Close">${icon("close", 16)}</button>
      </div>
      ${
        hasUpdate
          ? `<div class="ver-update-banner mb-8">
               <span class="fw-700">${esc(t("ver_new_available"))}：v${esc(versionInfo.remoteVersion)}</span>
             </div>`
          : ""
      }
      <div class="card" style="margin-bottom:10px;padding:10px 12px">
        <div class="row-between" style="padding:5px 0;border-bottom:1px solid var(--border)">
          <span class="small muted">${esc(t("ver_current"))}</span>
          <span class="mono fw-700">v${esc(APP_VERSION)}</span>
        </div>
        <div class="row-between" style="padding:5px 0;border-bottom:1px solid var(--border)">
          <span class="small muted">${esc(t("ver_remote"))}</span>
          <span class="mono" style="color:${hasUpdate ? "var(--accent)" : "var(--ok)"};font-weight:600">${esc(remoteText)}${
            versionInfo.remoteVersion && !hasUpdate ? ` · ${esc(t("ver_up_to_date"))}` : ""
          }</span>
        </div>
        <div class="row-between" style="padding:5px 0;border-bottom:1px solid var(--border)">
          <span class="small muted">${esc(t("ver_data_updated"))}</span>
          <span class="mono small">${esc(formatHkDateTime(versionInfo.generatedAt))}</span>
        </div>
        <div class="row-between" style="padding:5px 0">
          <span class="small muted">${esc(t("ver_total_stops"))}</span>
          <span class="mono small">${versionInfo.totalStops ? `${versionInfo.totalStops.toLocaleString()} 站` : "-"}</span>
        </div>
      </div>
      <div class="row" style="justify-content:flex-end;gap:8px;flex-wrap:wrap">
        <button type="button" class="btn btn-sm" id="btn-ver-check">${icon("refresh", 13)} ${esc(t("ver_check_btn"))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-ver-force">${icon("download", 13)} ${esc(t("ver_force_update"))}</button>
      </div>
    `;
  };

  openModal(renderSheetHtml(), (sheet) => {
    const bindSheet = () => {
      const closeBtn = sheet.querySelector("#ver-modal-close");
      if (closeBtn) closeBtn.onclick = closeModal;
      const checkBtn = sheet.querySelector("#btn-ver-check");
      if (checkBtn) {
        checkBtn.onclick = async () => {
          checkBtn.disabled = true;
          await checkRemoteVersion(true);
          sheet.innerHTML = renderSheetHtml();
          bindSheet();
          if (versionInfo.remoteVersion && versionInfo.remoteVersion !== APP_VERSION) {
            showToast(t("ver_checked_new", { v: versionInfo.remoteVersion }));
          } else {
            showToast(t("ver_checked_latest"));
          }
        };
      }
      const forceBtn = sheet.querySelector("#btn-ver-force");
      if (forceBtn) forceBtn.onclick = () => forceRefreshApp();
    };
    bindSheet();
  });
}

function applyLangChrome() {
  document.documentElement.lang = state.lang === "en" ? "en" : "zh-Hant";
  titleEl.textContent = t("app_title");
  btnLang.textContent = state.lang === "en" ? "繁" : "EN";
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  renderVersionPill();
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
    if (totalStops > 0) versionInfo.totalStops = totalStops;
    if (st.app_version) versionInfo.remoteVersion = String(st.app_version);
    if (st.generated_at) versionInfo.generatedAt = String(st.generated_at);
    else {
      const firstUpdated = keys.map((k) => ops[k]?.updated_at).find(Boolean);
      if (firstUpdated && !versionInfo.generatedAt) versionInfo.generatedAt = String(firstUpdated);
    }
    renderVersionPill();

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

if (btnVersion) {
  btnVersion.onclick = () => {
    openVersionModal();
    checkRemoteVersion(true);
  };
}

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
  checkRemoteVersion(false);
  if (awayMs >= AUTO_GPS_RESUME_MS && state.tab === "nearby" && !isUserInteracting()) {
    tryAutoLocateNearby();
    return;
  }
  if (awayMs >= 15000 && state.tab !== "search" && !isUserInteracting()) {
    refreshCurrentViewSilent();
  }
});

// Strip temporary cache-busting query param after force-refresh
try {
  const curUrl = new URL(window.location.href);
  if (curUrl.searchParams.has("_v")) {
    curUrl.searchParams.delete("_v");
    window.history.replaceState({}, "", curUrl.toString());
  }
} catch {
  // ignore
}

// Register PWA Service Worker (relative path supports GitHub Pages subpaths)
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

applyTheme();
applyLangChrome();
pollSyncStatus();
checkRemoteVersion(true);
renderCurrentView(false).then(() => {
  tryAutoLocateNearby();
});
