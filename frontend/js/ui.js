import { api } from "./api.js";
import { opLabel, pickLang, t } from "./i18n.js";
import { icon } from "./icons.js";
import { savePref, state } from "./state.js";

let leafletPromise = null;
let stopMapInstance = null;

export function ensureLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve, reject) => {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
    document.head.appendChild(css);

    const script = document.createElement("script");
    script.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
    script.onload = () => resolve(window.L);
    script.onerror = reject;
    document.head.appendChild(script);
  });
  return leafletPromise;
}

// Muted Morandi-calibrated MTR line colors for Japanese editorial palette
const MORANDI_MTR = {
  "#007078": "#2c6d73",
  "#F38B00": "#c78436",
  "#9A3B26": "#8f493b",
  "#6B208B": "#6d4282",
  "#5EB6E4": "#4f8fb0",
  "#B5BD00": "#8b9132",
  "#E60012": "#b83b44",
  "#0075C2": "#2b648a",
  "#00AB4E": "#2e7d5b",
  "#F550A6": "#b55d8b",
};

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function routeColor(operator, customColor) {
  if (customColor) {
    return MORANDI_MTR[customColor.toUpperCase()] || customColor;
  }
  switch (operator) {
    case "KMB": return "#b83b44";
    case "CTB": return "#cfa343";
    case "GMB": return "#2e7d5b";
    case "MTR": return "#2b648a";
    case "LRT": return "#a67c37";
    case "MTR_BUS": return "#355c8c";
    default: return "#4b4944";
  }
}

export function routeTextColor(operator, customColor) {
  if (operator === "CTB" && !customColor) return "#1d273b";
  return "#ffffff";
}

export function renderRouteBadge(operator, routeCode, customColor = null) {
  const bg = routeColor(operator, customColor);
  const fg = routeTextColor(operator, customColor);
  return `<span class="route-badge" style="background:${esc(bg)};color:${esc(fg)}">${esc(routeCode)}</span>`;
}

export function renderOpBadge(operator) {
  return `<span class="op-badge op-${esc(operator)}">${esc(opLabel(operator))}</span>`;
}

export function formatEtaPrimary(eta) {
  if (!eta || eta.eta_min === null || eta.eta_min === undefined) {
    return `<span class="eta-primary none">${esc(t("no_eta"))}</span>`;
  }
  if (eta.eta_min <= 0) {
    return `<span class="eta-primary arriving">${esc(t("arriving"))}</span>`;
  }
  return `<span class="eta-primary">${eta.eta_min}<span class="small"> ${esc(t("min_short"))}</span></span>`;
}

export function formatClock(isoStr) {
  if (!isoStr) return "--:--";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function showToast(msg) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

export function openModal(html, onMount = null) {
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.innerHTML = `<div class="modal-sheet">${html}</div>`;
  root.classList.remove("hidden");
  root.onclick = (e) => {
    if (e.target === root) closeModal();
  };
  if (onMount) onMount(root.querySelector(".modal-sheet"));
}

export function closeModal() {
  if (stopMapInstance) {
    try {
      stopMapInstance.remove();
    } catch {
      // ignore
    }
    stopMapInstance = null;
  }
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.classList.add("hidden");
  root.innerHTML = "";
}

export function renderStopLink(operator, stopId, nameTc, nameEn, lat = null, lng = null) {
  const label = pickLang(nameTc, nameEn);
  if (!label) return "";
  const payload = JSON.stringify({
    operator: operator || "",
    stop_id: stopId || "",
    name_tc: nameTc || label,
    name_en: nameEn || label,
    lat: lat ?? null,
    lng: lng ?? null,
  });
  return `<span class="stop-link" role="button" tabindex="0" data-map-stop="${esc(payload)}">${icon("pin", 11)}<span>${esc(label)}</span></span>`;
}

export function bindStopLinks(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll("[data-map-stop]").forEach((el) => {
    el.onclick = (e) => {
      e.stopPropagation();
      try {
        const info = JSON.parse(el.dataset.mapStop);
        openStopMapModal(info);
      } catch {
        // ignore
      }
    };
  });
}

function approxDistMeters(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * 111320;
  const dLng = (lng2 - lng1) * 111320 * Math.cos((lat1 * Math.PI) / 180);
  return Math.round(Math.hypot(dLat, dLng));
}

export async function openStopMapModal({ operator = "", stop_id = "", name_tc = "", name_en = "", lat = null, lng = null } = {}) {
  let sLat = lat;
  let sLng = lng;
  let tc = name_tc;
  let en = name_en;

  if ((sLat == null || sLng == null) && operator && stop_id) {
    try {
      const res = await api.stopInfo(operator, stop_id);
      const st = res?.stop;
      if (st) {
        sLat = st.lat ?? sLat;
        sLng = st.lng ?? sLng;
        tc = tc || st.name_tc || "";
        en = en || st.name_en || "";
      }
    } catch {
      // ignore
    }
  }

  const title = pickLang(tc, en) || stop_id;
  const subTitle = state.lang === "en" ? tc : en;

  if (sLat == null || sLng == null) {
    showToast(t("no_stop_coords"));
    return;
  }

  const userLoc = state.location;
  let distNote = "";
  if (userLoc?.lat != null && userLoc?.lng != null) {
    const dm = approxDistMeters(userLoc.lat, userLoc.lng, sLat, sLng);
    if (dm < 50000) {
      const walkM = dm <= 25 ? 1 : Math.max(1, Math.ceil(dm / 75) + (dm > 50 ? 1 : 0));
      distNote = dm >= 1000 ? `${(dm / 1000).toFixed(1)} km` : `${dm}m · ${t("walk_approx")} ${walkM} ${t("min")}`;
    }
  }

  const appleUrl = `https://maps.apple.com/?daddr=${encodeURIComponent(`${sLat},${sLng}`)}&dirflg=w`;
  const googleUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${sLat},${sLng}`)}&travelmode=walking`;

  openModal(
    `
    <div class="row-between mb-8">
      <div style="min-width:0;flex:1">
        <div class="row" style="gap:6px">
          ${operator ? renderOpBadge(operator) : ""}
          <h3 style="margin:0;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(title)}</h3>
        </div>
        ${subTitle && subTitle !== title ? `<div class="muted small" style="margin-top:2px">${esc(subTitle)}</div>` : ""}
        <div class="muted small mono" style="margin-top:2px">${sLat.toFixed(5)}, ${sLng.toFixed(5)}${distNote ? ` · ${esc(distNote)}` : ""}</div>
      </div>
      <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
    </div>

    <div id="stop-map-canvas" class="stop-map-canvas"></div>

    <div class="stop-map-actions">
      <a class="btn" href="${esc(appleUrl)}" target="_blank" rel="noopener noreferrer">${icon("map", 13)} ${esc(t("open_apple_maps"))}</a>
      <a class="btn" href="${esc(googleUrl)}" target="_blank" rel="noopener noreferrer">${icon("gps", 13)} ${esc(t("open_google_maps"))}</a>
      <button type="button" class="btn btn-primary" id="btn-stop-map-nearby">${icon("pin", 13)} ${esc(t("set_as_location"))}</button>
    </div>
    `,
    async (sheet) => {
      sheet.querySelector("#modal-close").onclick = closeModal;
      sheet.querySelector("#btn-stop-map-nearby").onclick = () => {
        state.location = { name_tc: tc || title, name_en: en || title, lat: sLat, lng: sLng };
        savePref("location", state.location);
        closeModal();
        window.dispatchEvent(new CustomEvent("hktg:switch-tab", { detail: "nearby" }));
      };

      try {
        const L = await ensureLeaflet();
        const el = sheet.querySelector("#stop-map-canvas");
        if (!el) return;
        stopMapInstance = L.map(el, { zoomControl: true, attributionControl: false }).setView([sLat, sLng], 17);
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(stopMapInstance);
        const stopColor = routeColor(operator || "MTR", null);
        L.circleMarker([sLat, sLng], {
          radius: 9,
          color: "#ffffff",
          weight: 2.5,
          fillColor: stopColor,
          fillOpacity: 1,
        })
          .bindPopup(`<b>${esc(title)}</b>`)
          .addTo(stopMapInstance)
          .openPopup();

        if (userLoc?.lat != null && userLoc?.lng != null) {
          const dm = approxDistMeters(userLoc.lat, userLoc.lng, sLat, sLng);
          if (dm >= 30 && dm <= 2500) {
            L.circleMarker([userLoc.lat, userLoc.lng], {
              radius: 6,
              color: "#ffffff",
              weight: 2,
              fillColor: "#23415a",
              fillOpacity: 0.95,
            }).addTo(stopMapInstance);
            stopMapInstance.fitBounds(
              [
                [sLat, sLng],
                [userLoc.lat, userLoc.lng],
              ],
              { padding: [32, 32], maxZoom: 17 }
            );
          }
        }
        setTimeout(() => stopMapInstance?.invalidateSize(), 120);
      } catch {
        // ignore map load errors
      }
    }
  );
}

export async function openBookmarkPicker({ kind, title, payload }) {
  try {
    const res = await api.listBookmarkGroups();
    state.bookmarkGroups = res.groups || [];
  } catch {
    // use cached
  }
  const groups = state.bookmarkGroups;
  const options = groups
    .map(
      (g) =>
        `<button type="button" class="btn" style="width:100%;justify-content:space-between;margin-bottom:6px" data-gid="${g.id}">
          <span class="row">${icon("folder", 15)} <span>${esc(g.name)}</span></span>
          <span class="muted mono">${(g.bookmarks || []).length}</span>
        </button>`
    )
    .join("");

  openModal(
    `
    <div class="row-between mb-8">
      <h3 style="margin:0;font-size:15px;font-weight:600">${esc(t("choose_group"))}</h3>
      <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
    </div>
    <div class="mb-8">
      <input id="bm-title-input" class="input" value="${esc(title)}" />
    </div>
    <div>${options}</div>
    `,
    (sheet) => {
      sheet.querySelector("#modal-close").onclick = closeModal;
      sheet.querySelectorAll("[data-gid]").forEach((btn) => {
        btn.onclick = async () => {
          const gid = Number(btn.dataset.gid);
          const customTitle = sheet.querySelector("#bm-title-input").value.trim() || title;
          try {
            await api.createBookmark(gid, kind, customTitle, payload);
            showToast(t("bookmarks_saved"));
            closeModal();
            window.dispatchEvent(new CustomEvent("hktg:bookmarks-changed"));
          } catch (err) {
            showToast(err.message);
          }
        };
      });
    }
  );
}

function hhmmToMin(str) {
  if (!str) return null;
  const p = String(str).split(":");
  return p.length >= 2 ? Number(p[0]) * 60 + Number(p[1]) : null;
}

function renderTimetableHtml(operator, tt) {
  if (operator === "MTR" || operator === "LRT") {
    return `<div class="tt-card muted">${esc(t("tt_rail_note"))}</div>`;
  }
  if (!tt || !tt.schedule || !Object.keys(tt.schedule).length) {
    return `<div class="tt-card muted">${esc(t("tt_unavailable"))}</div>`;
  }

  const hkNow = new Date(Date.now() + 8 * 3600000);
  const wd = hkNow.getUTCDay();
  const todayKey = wd === 0 ? "holiday" : wd === 6 ? "saturday" : "weekday";
  const nowMin = hkNow.getUTCHours() * 60 + hkNow.getUTCMinutes();

  const fareBanner =
    tt.full_fare != null
      ? `<div class="tt-card row-between">
           <span class="fw-700 small">${esc(t("full_fare"))}</span>
           <span class="fw-700 mono" style="color:var(--text)">HK$ ${Number(tt.full_fare).toFixed(1)}</span>
         </div>`
      : "";

  const dayCards = ["weekday", "saturday", "holiday"]
    .filter((dk) => tt.schedule[dk])
    .map((dk) => {
      const day = tt.schedule[dk];
      const isToday = dk === todayKey;
      const periodsHtml = (day.periods || [])
        .map((p) => {
          const st = hhmmToMin(p.start);
          const et = hhmmToMin(p.end);
          const isNow = isToday && st !== null && et !== null && nowMin >= st && nowMin <= et;
          const hwText =
            p.min_hw === p.max_hw
              ? t("every_min", { a: p.min_hw })
              : t("every_range_min", { a: p.min_hw, b: p.max_hw });
          return `
            <div class="tt-period-row ${isNow ? "active-now" : ""}">
              <span class="mono">${esc(p.start)} – ${esc(p.end)}</span>
              <span class="mono">${esc(hwText)}</span>
            </div>
          `;
        })
        .join("");

      const depsHtml = (day.departures || []).length
        ? `<div class="mt-8">
             <div class="muted small mb-8">${esc(t("fixed_departures"))}</div>
             <div class="row-wrap">${day.departures.map((d) => `<span class="eta-sub-pill mono">${esc(d)}</span>`).join("")}</div>
           </div>`
        : "";

      return `
        <div class="tt-card">
          <div class="row-between mb-8">
            <span class="fw-700 small">${isToday ? `<span style="color:var(--accent)">● </span>` : ""}${esc(t(`day_${dk}`))}</span>
            <span class="muted mono">${esc(t("first_bus"))} ${esc(day.first || "-")} · ${esc(t("last_bus"))} ${esc(day.last || "-")}</span>
          </div>
          ${periodsHtml}
          ${depsHtml}
        </div>
      `;
    })
    .join("");

  return `${fareBanner}${dayCards}<div class="muted small" style="text-align:center;margin-top:8px">${esc(t("tt_source"))}</div>`;
}

export async function openRouteDetailModal(operator, routeKey, highlightStopId = null, initialTab = "stops") {
  openModal(
    `
    <div class="row-between mb-8">
      <h3 style="margin:0;font-size:15px;font-weight:600">${esc(t("loading"))}</h3>
      <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
    </div>
    `,
    (sheet) => {
      sheet.querySelector("#modal-close").onclick = closeModal;
    }
  );

  try {
    const [res, ttRes, searchSiblings] = await Promise.all([
      api.routeStops(operator, routeKey),
      api.routeTimetable(operator, routeKey).catch(() => ({ timetable: null })),
      api.search(routeKey.split(":")[0], [operator]).catch(() => ({ routes: [] })),
    ]);

    const route = res.route;
    const stops = res.stops || [];
    const tt = ttRes?.timetable || null;
    const dest = pickLang(route.dest_tc, route.dest_en);
    const orig = pickLang(route.orig_tc, route.orig_en);
    const color = route.extra?.color || null;

    const oppRoute = (searchSiblings.routes || []).find(
      (r) =>
        r.operator === operator &&
        r.route_code.toUpperCase() === route.route_code.toUpperCase() &&
        r.route_key !== res.route_key &&
        r.direction !== route.direction
    );

    const renderStopsList = () =>
      stops
        .map(
          (s) => `
      <div class="eta-row" data-stop-id="${esc(s.stop_id)}" style="${s.stop_id === highlightStopId ? "background:var(--accent-soft);padding-left:8px;padding-right:8px;border-radius:6px;" : ""}">
        <div class="eta-route-info" data-load-stop-eta="${esc(s.stop_id)}">
          <span class="muted mono" style="min-width:24px">${s.seq}.</span>
          <div class="eta-dest">
            <div class="eta-dest-main">${renderStopLink(operator, s.stop_id, s.name_tc, s.name_en, s.lat, s.lng)}</div>
            <div class="eta-dest-sub" id="modal-eta-${esc(s.stop_id)}">${state.lang === "en" ? "Tap to check ETA" : "點擊查看實時到站"}</div>
          </div>
        </div>
        <button type="button" class="btn-icon" data-bm-stop="${esc(s.stop_id)}" data-bm-name-tc="${esc(s.name_tc)}" data-bm-name-en="${esc(s.name_en)}" title="Bookmark">${icon("star", 15)}</button>
      </div>
    `
        )
        .join("");

    let activeTab = initialTab;

    const renderSheet = () => {
      openModal(
        `
        <div class="row-between mb-8">
          <div class="row" style="min-width:0">
            ${renderOpBadge(operator)}
            ${renderRouteBadge(operator, route.route_code, color)}
            <div style="min-width:0">
              <div class="fw-700" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(t("to_dest"))} ${esc(dest)}</div>
              <div class="muted" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(orig)} → ${esc(dest)}</div>
            </div>
          </div>
          <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
        </div>

        <div class="row-wrap mb-8">
          <button type="button" class="btn btn-primary btn-sm" id="btn-start-transfer">${icon("transfer", 14)} ${esc(t("use_for_transfer"))}</button>
          ${oppRoute ? `<button type="button" class="btn btn-sm" id="btn-flip-dir">${icon("swap", 14)} ${esc(t("flip_direction"))}</button>` : ""}
          ${activeTab === "stops" ? `<button type="button" class="btn btn-sm" id="btn-load-all-etas">${icon("bolt", 14)} ${esc(t("load_all_etas"))}</button>` : ""}
        </div>

        <div class="modal-tabs">
          <button type="button" class="modal-tab-btn ${activeTab === "stops" ? "active" : ""}" data-rtab="stops">
            ${icon("pin", 14)} ${esc(t("route_tab_stops"))} (${stops.length})
          </button>
          <button type="button" class="modal-tab-btn ${activeTab === "timetable" ? "active" : ""}" data-rtab="timetable">
            ${icon("clock", 14)} ${esc(t("route_tab_timetable"))}
          </button>
        </div>

        <div id="route-modal-body">
          ${activeTab === "stops" ? (renderStopsList() || `<div class="muted">${esc(t("no_eta"))}</div>`) : renderTimetableHtml(operator, tt)}
        </div>
        `,
        (sheet) => {
          sheet.querySelector("#modal-close").onclick = closeModal;

          sheet.querySelector("#btn-start-transfer").onclick = () => {
            closeModal();
            window.dispatchEvent(
              new CustomEvent("hktg:start-transfer", {
                detail: { operator, route_key: res.route_key, route, stops, board_stop_id: highlightStopId || "" },
              })
            );
          };

          const flipBtn = sheet.querySelector("#btn-flip-dir");
          if (flipBtn && oppRoute) {
            flipBtn.onclick = () => openRouteDetailModal(operator, oppRoute.route_key, null, activeTab);
          }

          sheet.querySelectorAll("[data-rtab]").forEach((btn) => {
            btn.onclick = () => {
              activeTab = btn.dataset.rtab;
              renderSheet();
            };
          });

          const renderEtasToEl = (el, etas) => {
            if (!el) return;
            if (!etas || !etas.length) {
              el.textContent = t("no_eta");
              return;
            }
            el.innerHTML = etas
              .slice(0, 3)
              .map((e) => {
                const m = e.eta_min === null ? t("no_eta") : e.eta_min <= 0 ? t("arriving") : `${e.eta_min} ${t("min")}`;
                const plat = e.platform ? ` (${t("platform")} ${e.platform})` : "";
                const opTag = e.joint_operated && e.eta_operator ? ` · ${opLabel(e.eta_operator)}` : "";
                return `<span class="eta-sub-pill" style="margin-right:4px;color:var(--text);font-weight:600">${esc(m)}${esc(plat)}${esc(opTag)}</span>`;
              })
              .join("");
          };

          bindStopLinks(sheet);

          const loadAllBtn = sheet.querySelector("#btn-load-all-etas");
          if (loadAllBtn) {
            loadAllBtn.onclick = async () => {
              loadAllBtn.disabled = true;
              loadAllBtn.innerHTML = `${icon("refresh", 14)} ${esc(t("loading"))}`;
              try {
                const allRes = await api.routeAllEtas(operator, res.route_key, true);
                const byStop = allRes.by_stop || {};
                for (const s of stops) {
                  const target = sheet.querySelector(`#modal-eta-${CSS.escape(s.stop_id)}`);
                  renderEtasToEl(target, byStop[s.stop_id] || []);
                }
              } catch (err) {
                showToast(err.message);
              } finally {
                loadAllBtn.disabled = false;
                loadAllBtn.innerHTML = `${icon("bolt", 14)} ${esc(t("load_all_etas"))}`;
              }
            };
          }

          async function loadStopEta(sid) {
            const target = sheet.querySelector(`#modal-eta-${CSS.escape(sid)}`);
            if (!target) return;
            target.textContent = t("loading");
            try {
              const r = await api.batchEta([{ operator, route_key: res.route_key, stop_id: sid }]);
              renderEtasToEl(target, r.results?.[0]?.etas || []);
            } catch {
              target.textContent = t("no_eta");
            }
          }

          sheet.querySelectorAll("[data-load-stop-eta]").forEach((el) => {
            el.onclick = () => loadStopEta(el.dataset.loadStopEta);
          });

          if (activeTab === "stops" && highlightStopId) {
            loadStopEta(highlightStopId);
          }

          sheet.querySelectorAll("[data-bm-stop]").forEach((btn) => {
            btn.onclick = () => {
              const sid = btn.dataset.bmStop;
              const sname = pickLang(btn.dataset.bmNameTc, btn.dataset.bmNameEn);
              openBookmarkPicker({
                kind: "stop_route",
                title: `${route.route_code} → ${dest} @ ${sname}`,
                payload: {
                  operator,
                  route_key: res.route_key,
                  route_code: route.route_code,
                  direction: route.direction,
                  dest_tc: route.dest_tc,
                  dest_en: route.dest_en,
                  stop_id: sid,
                  stop_name_tc: btn.dataset.bmNameTc,
                  stop_name_en: btn.dataset.bmNameEn,
                  color,
                },
              });
            };
          });
        }
      );
    };

    renderSheet();
  } catch (err) {
    showToast(err.message);
    closeModal();
  }
}
