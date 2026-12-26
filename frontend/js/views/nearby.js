import { api } from "../api.js";
import { opLabel, pickLang, t } from "../i18n.js";
import { icon } from "../icons.js";
import { PRESET_LOCATIONS, savePref, state } from "../state.js";
import {
  esc,
  formatEtaPrimary,
  openBookmarkPicker,
  openRouteDetailModal,
  renderOpBadge,
  renderRouteBadge,
  routeColor,
  showToast,
} from "../ui.js";

const ALL_OPS = ["KMB", "CTB", "MTR", "GMB", "LRT", "MTR_BUS"];
let leafletPromise = null;
let mapInstance = null;
let mapLayerGroup = null;

function ensureLeaflet() {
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

function approxDistM(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * 111320;
  const dLng = (lng2 - lng1) * 111320 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
}

export async function refreshNearbyInPlace(container, { updateHeader = false } = {}) {
  if (!container.querySelector("#nearby-list")) {
    await renderNearby(container, { forceRefresh: true });
    return;
  }
  const loc = state.location;
  if (updateHeader) {
    const locName = pickLang(loc.name_tc, loc.name_en);
    const tEl = container.querySelector("#nearby-loc-title");
    const cEl = container.querySelector("#nearby-loc-coords");
    if (tEl) tEl.innerHTML = `${icon("pin", 15)} <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(locName)}</span>`;
    if (cEl) cEl.textContent = `${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}`;
    container.querySelectorAll("[data-preset-idx]").forEach((btn) => {
      const p = PRESET_LOCATIONS[Number(btn.dataset.presetIdx)];
      const active = p && Math.abs(p.lat - loc.lat) < 0.001 && Math.abs(p.lng - loc.lng) < 0.001;
      btn.classList.toggle("active", Boolean(active));
    });
  }
  try {
    const data = await api.nearby(loc.lat, loc.lng, state.radius, state.nearbyOperators, true);
    state.nearbyData = data;
    renderStopList(container, data.stops || []);
    if (state.showMap) {
      await renderMiniMap(container, loc, data.stops || [], !updateHeader);
    }
  } catch {
    // Keep existing list on transient silent refresh failure
  }
}

export async function renderNearby(container, { forceRefresh = false, preserveMap = false } = {}) {
  const loc = state.location;
  const locName = pickLang(loc.name_tc, loc.name_en);

  if (!preserveMap || !container.querySelector("#nearby-list")) {
    if (mapInstance) {
      mapInstance.remove();
      mapInstance = null;
      mapLayerGroup = null;
    }

    container.innerHTML = `
      <div class="card">
        <div class="row-between mb-8">
          <div style="min-width:0">
            <div class="fw-700 row" style="gap:6px" id="nearby-loc-title">${icon("pin", 15)} <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(locName)}</span></div>
            <div class="muted mono" id="nearby-loc-coords">${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}</div>
          </div>
          <div class="row" style="flex-shrink:0">
            <button type="button" class="btn btn-sm" id="btn-gps">${icon("gps", 14)} ${esc(t("use_gps"))}</button>
            <button type="button" class="btn btn-sm ${state.showMap ? "btn-primary" : ""}" id="btn-toggle-map">
              ${icon("map", 14)} ${esc(state.showMap ? t("map_hide") : t("map_show"))}
            </button>
          </div>
        </div>

        <div class="row mb-8">
          <input id="nearby-place-input" class="input" placeholder="${esc(t("place_placeholder"))}" />
          <button type="button" class="btn btn-sm" id="btn-place-go" aria-label="Search">${icon("search", 15)}</button>
        </div>
        <div id="nearby-place-results"></div>

        <div class="chip-row" id="preset-loc-row">
          ${PRESET_LOCATIONS.map(
            (p, i) => `
            <button type="button" class="chip ${Math.abs(p.lat - loc.lat) < 0.001 && Math.abs(p.lng - loc.lng) < 0.001 ? "active" : ""}" data-preset-idx="${i}">
              ${esc(pickLang(p.name_tc, p.name_en))}
            </button>`
          ).join("")}
        </div>

        <div class="row-between" style="flex-wrap:wrap;gap:6px">
          <div class="chip-row" style="margin:0;padding:0">
            <button type="button" class="chip ${state.nearbyOperators.length === 0 ? "active" : ""}" data-op="ALL">${esc(t("all_ops"))}</button>
            ${ALL_OPS.map(
              (op) => `
              <button type="button" class="chip ${state.nearbyOperators.includes(op) ? "active" : ""}" data-op="${op}">
                ${esc(opLabel(op))}
              </button>`
            ).join("")}
          </div>
          <div class="row">
            ${[300, 500, 800]
              .map(
                (r) => `<button type="button" class="btn btn-sm ${state.radius === r ? "btn-primary" : ""}" data-radius="${r}">${r}m</button>`
              )
              .join("")}
          </div>
        </div>
      </div>

      ${
        state.showMap
          ? `
          <div class="mini-map-container">
            <div id="nearby-mini-map" class="mini-map-wrap"></div>
            <div class="map-crosshair" aria-hidden="true"></div>
            <button type="button" id="btn-search-map-area" class="map-search-area-btn hidden">
              ${icon("search", 14)} ${esc(t("search_this_area"))}
            </button>
            <div class="map-hint-bar">${esc(t("map_tap_hint"))}</div>
          </div>`
          : ""
      }
      <div id="nearby-list"><div class="empty-state">${esc(t("loading"))}</div></div>
    `;

    bindNearbyControls(container);
  } else {
    const tEl = container.querySelector("#nearby-loc-title");
    const cEl = container.querySelector("#nearby-loc-coords");
    if (tEl) tEl.innerHTML = `${icon("pin", 15)} <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(locName)}</span>`;
    if (cEl) cEl.textContent = `${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}`;
    const list = container.querySelector("#nearby-list");
    if (list) list.innerHTML = `<div class="empty-state">${esc(t("loading"))}</div>`;
  }

  try {
    const data = await api.nearby(loc.lat, loc.lng, state.radius, state.nearbyOperators, forceRefresh);
    state.nearbyData = data;
    renderStopList(container, data.stops || []);
    if (state.showMap) {
      await renderMiniMap(container, loc, data.stops || [], preserveMap);
    }
  } catch (err) {
    const list = container.querySelector("#nearby-list");
    if (list) list.innerHTML = `<div class="empty-state">${esc(err.message)}</div>`;
  }
}

function bindNearbyControls(container) {
  container.querySelector("#btn-gps").onclick = () => {
    if (!navigator.geolocation) {
      showToast(t("gps_failed"));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        state.location = {
          name_tc: "目前位置 (GPS)",
          name_en: "Current Location (GPS)",
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        };
        savePref("location", state.location);
        showToast(t("loc_updated"));
        renderNearby(container, { forceRefresh: true });
      },
      () => showToast(t("gps_failed")),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  container.querySelector("#btn-toggle-map").onclick = () => {
    state.showMap = !state.showMap;
    if (!state.showMap && mapInstance) {
      mapInstance.remove();
      mapInstance = null;
      mapLayerGroup = null;
    }
    renderNearby(container);
  };

  const placeInput = container.querySelector("#nearby-place-input");
  const placeResBox = container.querySelector("#nearby-place-results");
  const runPlaceSearch = async () => {
    const q = placeInput.value.trim();
    if (!q) {
      placeResBox.innerHTML = "";
      return;
    }
    placeResBox.innerHTML = `<div class="muted mb-8">${esc(t("loading"))}</div>`;
    try {
      const res = await api.places(q);
      const places = res.places || [];
      if (!places.length) {
        placeResBox.innerHTML = `<div class="muted mb-8">未搵到相符香港地點</div>`;
        return;
      }
      placeResBox.innerHTML = `
        <div class="search-dropdown mb-8">
          ${places
            .map(
              (p, i) => `
            <div class="search-option" data-place-i="${i}">
              ${icon("pin", 15)}
              <div>
                <div class="fw-700 small">${esc(pickLang(p.name_tc, p.name_en))}</div>
                <div class="muted">${esc(pickLang(p.district_tc, p.district_en))}</div>
              </div>
            </div>`
            )
            .join("")}
        </div>
      `;
      placeResBox.querySelectorAll("[data-place-i]").forEach((el) => {
        el.onclick = () => {
          const p = places[Number(el.dataset.placeI)];
          state.location = { name_tc: p.name_tc, name_en: p.name_en, lat: p.lat, lng: p.lng };
          savePref("location", state.location);
          renderNearby(container, { forceRefresh: true });
        };
      });
    } catch {
      placeResBox.innerHTML = "";
    }
  };
  container.querySelector("#btn-place-go").onclick = runPlaceSearch;
  placeInput.onkeydown = (e) => {
    if (e.key === "Enter") runPlaceSearch();
  };

  container.querySelectorAll("[data-preset-idx]").forEach((btn) => {
    btn.onclick = () => {
      state.location = PRESET_LOCATIONS[Number(btn.dataset.presetIdx)];
      savePref("location", state.location);
      renderNearby(container, { forceRefresh: true });
    };
  });

  container.querySelectorAll("[data-op]").forEach((btn) => {
    btn.onclick = () => {
      const op = btn.dataset.op;
      if (op === "ALL") {
        state.nearbyOperators = [];
      } else if (state.nearbyOperators.includes(op)) {
        state.nearbyOperators = state.nearbyOperators.filter((x) => x !== op);
      } else {
        state.nearbyOperators = [...state.nearbyOperators, op];
      }
      renderNearby(container);
    };
  });

  container.querySelectorAll("[data-radius]").forEach((btn) => {
    btn.onclick = () => {
      state.radius = Number(btn.dataset.radius);
      savePref("radius", state.radius);
      renderNearby(container, { preserveMap: state.showMap });
    };
  });
}

function renderStopList(container, stops) {
  const list = container.querySelector("#nearby-list");
  if (!list) return;
  if (!stops.length) {
    list.innerHTML = `<div class="card empty-state"><div class="big-ico">${icon("pin", 28)}</div><div>${esc(t("nearby_empty"))}</div></div>`;
    return;
  }

  list.innerHTML = stops
    .map((s) => {
      const stopName = pickLang(s.name_tc, s.name_en);
      const cardId = `stop-card-${s.operator}-${s.stop_id}`;
      const routesHtml = (s.routes || [])
        .slice(0, 12)
        .map((r) => {
          const dest = pickLang(r.dest_tc, r.dest_en);
          const first = r.etas?.[0] || null;
          const rest = (r.etas || []).slice(1, 3);
          const subHtml = rest
            .map((e) => `<span class="eta-sub-pill">${e.eta_min === null ? "-" : e.eta_min <= 0 ? t("arriving") : `${e.eta_min}${t("min_short")}`}</span>`)
            .join("");
          const extraBits = [];
          if (first?.platform) extraBits.push(`${t("platform")} ${first.platform}`);
          if (first?.train_length) extraBits.push(`${first.train_length}${t("cars")}`);
          const rmk = pickLang(first?.remark_tc, first?.remark_en);
          if (rmk && r.operator !== "MTR") extraBits.push(rmk);

          return `
            <div class="eta-row">
              <div class="eta-route-info" data-open-route="${esc(r.operator)}|${esc(r.route_key)}|${esc(s.stop_id)}">
                ${renderRouteBadge(r.operator, r.route_code, r.color)}
                <div class="eta-dest">
                  <div class="eta-dest-main">${esc(t("to_dest"))} ${esc(dest)}</div>
                  <div class="eta-dest-sub">${esc(extraBits.join(" · "))}</div>
                </div>
              </div>
              <div class="eta-times">
                <div>
                  ${formatEtaPrimary(first)}
                  ${subHtml ? `<div class="eta-sub-pills">${subHtml}</div>` : ""}
                </div>
                <button type="button" class="btn-icon" title="Bookmark"
                  data-bm-route="${esc(
                    JSON.stringify({
                      operator: r.operator,
                      route_key: r.route_key,
                      route_code: r.route_code,
                      direction: r.direction,
                      dest_tc: r.dest_tc,
                      dest_en: r.dest_en,
                      stop_id: s.stop_id,
                      stop_name_tc: s.name_tc,
                      stop_name_en: s.name_en,
                      color: r.color || null,
                    })
                  )}">${icon("star", 15)}</button>
              </div>
            </div>
          `;
        })
        .join("");

      return `
        <section class="card stop-card" id="${esc(cardId)}">
          <div class="card-header">
            <div style="min-width:0">
              <div class="row">
                ${renderOpBadge(s.operator)}
                <span class="fw-700" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(stopName)}</span>
              </div>
              <div class="muted mono" style="margin-top:3px">
                ${s.distance_m}m · ${esc(t("walk_approx"))} ${s.walk_min} ${esc(t("min"))}
              </div>
            </div>
          </div>
          <div>${routesHtml || `<div class="muted">${esc(t("no_eta"))}</div>`}</div>
        </section>
      `;
    })
    .join("");

  list.querySelectorAll("[data-open-route]").forEach((el) => {
    el.onclick = () => {
      const [op, rk, sid] = el.dataset.openRoute.split("|");
      openRouteDetailModal(op, rk, sid);
    };
  });

  list.querySelectorAll("[data-bm-route]").forEach((btn) => {
    btn.onclick = () => {
      const payload = JSON.parse(btn.dataset.bmRoute);
      const dest = pickLang(payload.dest_tc, payload.dest_en);
      const sname = pickLang(payload.stop_name_tc, payload.stop_name_en);
      openBookmarkPicker({
        kind: "stop_route",
        title: `${payload.route_code} → ${dest} @ ${sname}`,
        payload,
      });
    };
  });
}

async function renderMiniMap(container, loc, stops, keepView = false) {
  const mapEl = container.querySelector("#nearby-mini-map");
  const areaBtn = container.querySelector("#btn-search-map-area");
  if (!mapEl) return;

  try {
    const L = await ensureLeaflet();
    if (!mapInstance) {
      mapInstance = L.map(mapEl, { zoomControl: true }).setView([loc.lat, loc.lng], 16);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap",
        maxZoom: 19,
      }).addTo(mapInstance);
      mapLayerGroup = L.layerGroup().addTo(mapInstance);

      mapInstance.on("moveend", () => {
        if (!areaBtn || !mapInstance) return;
        const c = mapInstance.getCenter();
        const moved = approxDistM(state.location.lat, state.location.lng, c.lat, c.lng);
        areaBtn.classList.toggle("hidden", moved < 35);
      });

      mapInstance.on("click", (e) => {
        const { lat, lng } = e.latlng;
        mapInstance.panTo([lat, lng]);
        state.location = {
          name_tc: `地圖位置 (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
          name_en: `Map Point (${lat.toFixed(4)}, ${lng.toFixed(4)})`,
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
        };
        savePref("location", state.location);
        if (areaBtn) areaBtn.classList.add("hidden");
        renderNearby(container, { forceRefresh: true, preserveMap: true });
      });

      if (areaBtn) {
        areaBtn.onclick = () => {
          const c = mapInstance.getCenter();
          state.location = {
            name_tc: `地圖區域 (${c.lat.toFixed(4)}, ${c.lng.toFixed(4)})`,
            name_en: `Map Area (${c.lat.toFixed(4)}, ${c.lng.toFixed(4)})`,
            lat: Number(c.lat.toFixed(6)),
            lng: Number(c.lng.toFixed(6)),
          };
          savePref("location", state.location);
          areaBtn.classList.add("hidden");
          renderNearby(container, { forceRefresh: true, preserveMap: true });
        };
      }
    } else if (!keepView) {
      mapInstance.setView([loc.lat, loc.lng], mapInstance.getZoom());
    }

    if (areaBtn) areaBtn.classList.add("hidden");
    mapLayerGroup.clearLayers();

    L.circle([loc.lat, loc.lng], {
      radius: state.radius,
      color: "#23415a",
      fillOpacity: 0.08,
      weight: 1.5,
    }).addTo(mapLayerGroup);

    L.circleMarker([loc.lat, loc.lng], {
      radius: 6,
      color: "#ffffff",
      weight: 2,
      fillColor: "#23415a",
      fillOpacity: 1,
    })
      .addTo(mapLayerGroup)
      .bindPopup(esc(pickLang(loc.name_tc, loc.name_en)));

    for (const s of stops) {
      if (s.lat == null || s.lng == null) continue;
      const color = routeColor(s.operator);
      const m = L.circleMarker([s.lat, s.lng], {
        radius: 7,
        color: "#ffffff",
        weight: 2,
        fillColor: color,
        fillOpacity: 0.95,
      }).addTo(mapLayerGroup);

      m.bindTooltip(`${opLabel(s.operator)} · ${pickLang(s.name_tc, s.name_en)} (${s.distance_m}m)`);
      m.on("click", (ev) => {
        L.DomEvent.stopPropagation(ev);
        const card = document.getElementById(`stop-card-${s.operator}-${s.stop_id}`);
        if (card) {
          document.querySelectorAll(".stop-card.highlighted").forEach((c) => c.classList.remove("highlighted"));
          card.classList.add("highlighted");
          card.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      });
    }
  } catch {
    mapEl.innerHTML = `<div class="empty-state">地圖載入失敗（請檢查網絡連線）</div>`;
  }
}
