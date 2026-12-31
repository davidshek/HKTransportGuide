import { api } from "../api.js";
import { opLabel, pickLang, t } from "../i18n.js";
import { icon } from "../icons.js";
import { savePref, state } from "../state.js";
import {
  esc,
  openRouteDetailModal,
  openStopMapModal,
  renderOpBadge,
  renderRouteBadge,
  showToast,
} from "../ui.js";

const ALL_OPS = ["KMB", "CTB", "MTR", "GMB", "LRT", "MTR_BUS"];
let debounceTimer = null;

export function renderSearch(container) {
  container.innerHTML = `
    <div class="card">
      <input id="global-search-input" class="input mb-8" value="${esc(state.searchQuery)}" placeholder="${esc(t("search_ph"))}" />
      <div class="chip-row" style="margin-bottom:0">
        <button type="button" class="chip ${state.searchOperators.length === 0 ? "active" : ""}" data-sop="ALL">${esc(t("all_ops"))}</button>
        ${ALL_OPS.map(
          (op) => `
          <button type="button" class="chip ${state.searchOperators.includes(op) ? "active" : ""}" data-sop="${op}">
            ${esc(opLabel(op))}
          </button>`
        ).join("")}
      </div>
    </div>
    <div id="search-results-wrap"></div>
  `;

  const input = container.querySelector("#global-search-input");
  input.oninput = () => {
    state.searchQuery = input.value;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => runSearch(container), 200);
  };

  container.querySelectorAll("[data-sop]").forEach((btn) => {
    btn.onclick = () => {
      const op = btn.dataset.sop;
      if (op === "ALL") state.searchOperators = [];
      else if (state.searchOperators.includes(op))
        state.searchOperators = state.searchOperators.filter((x) => x !== op);
      else state.searchOperators = [...state.searchOperators, op];
      renderSearch(container);
    };
  });

  if (state.searchQuery.trim()) {
    runSearch(container);
  } else {
    renderEmptyHints(container);
  }
}

function renderEmptyHints(container) {
  const wrap = container.querySelector("#search-results-wrap");
  if (!wrap) return;
  const quickTerms = ["33B", "98", "271", "969", "TWL", "EAL", "507", "K51", "20A", "觀塘", "旺角"];
  wrap.innerHTML = `
    <div class="card">
      <div class="section-title">快速搜尋</div>
      <div class="row-wrap">
        ${quickTerms.map((q) => `<button type="button" class="chip" data-quick-q="${esc(q)}">${esc(q)}</button>`).join("")}
      </div>
    </div>
  `;
  wrap.querySelectorAll("[data-quick-q]").forEach((btn) => {
    btn.onclick = () => {
      state.searchQuery = btn.dataset.quickQ;
      const inp = container.querySelector("#global-search-input");
      if (inp) inp.value = state.searchQuery;
      runSearch(container);
    };
  });
}

async function runSearch(container) {
  const wrap = container.querySelector("#search-results-wrap");
  const q = state.searchQuery.trim();
  if (!q) {
    renderEmptyHints(container);
    return;
  }
  wrap.innerHTML = `<div class="card empty-state">${esc(t("loading"))}</div>`;
  try {
    const res = await api.search(q, state.searchOperators);
    state.searchResults = res;
    const routes = res.routes || [];
    const stops = res.stops || [];

    if (!routes.length && !stops.length) {
      wrap.innerHTML = `<div class="card empty-state">未搵到與「${esc(q)}」相關嘅路線或車站</div>`;
      return;
    }

    let html = "";
    if (routes.length) {
      html += `
        <div class="card">
          <div class="section-title">${esc(t("routes_heading"))} (${routes.length})</div>
          ${routes
            .map((r) => {
              const dest = pickLang(r.dest_tc, r.dest_en);
              const orig = pickLang(r.orig_tc, r.orig_en);
              return `
                <div class="eta-row">
                  <div class="eta-route-info" data-open-sroute="${esc(r.operator)}|${esc(r.route_key)}">
                    ${renderRouteBadge(r.operator, r.route_code, r.extra?.color || null)}
                    <div class="eta-dest">
                      <div class="row" style="gap:6px">
                        ${renderOpBadge(r.operator)}
                        <span class="eta-dest-main">${esc(t("to_dest"))} ${esc(dest)}</span>
                      </div>
                      <div class="eta-dest-sub">${esc(orig)} → ${esc(dest)}</div>
                    </div>
                  </div>
                  <span class="muted">${icon("chevronRight", 15)}</span>
                </div>
              `;
            })
            .join("")}
        </div>
      `;
    }

    if (stops.length) {
      html += `
        <div class="card">
          <div class="section-title">${esc(t("stops_heading"))} (${stops.length})</div>
          ${stops
            .map(
              (s, si) => `
              <div class="eta-row">
                <div class="eta-route-info" data-open-sstop="${si}">
                  ${renderOpBadge(s.operator)}
                  <div class="eta-dest">
                    <div class="eta-dest-main"><span class="stop-link">${icon("pin", 11)}<span>${esc(pickLang(s.name_tc, s.name_en))}</span></span></div>
                    <div class="eta-dest-sub">${esc(pickLang(s.name_en, s.name_tc))}</div>
                  </div>
                </div>
                ${
                  s.lat != null && s.lng != null
                    ? `<button type="button" class="btn btn-sm" data-goto-nearby="${s.lat}|${s.lng}|${esc(s.name_tc)}|${esc(
                        s.name_en
                      )}">${icon("pin", 13)} ${esc(t("set_as_location"))}</button>`
                    : ""
                }
              </div>
            `
            )
            .join("")}
        </div>
      `;
    }

    wrap.innerHTML = html;

    wrap.querySelectorAll("[data-open-sroute]").forEach((el) => {
      el.onclick = () => {
        const [op, rk] = el.dataset.openSroute.split("|");
        openRouteDetailModal(op, rk);
      };
    });

    wrap.querySelectorAll("[data-open-sstop]").forEach((el) => {
      el.onclick = () => {
        const s = stops[Number(el.dataset.openSstop)];
        if (s) openStopMapModal(s);
      };
    });

    wrap.querySelectorAll("[data-goto-nearby]").forEach((btn) => {
      btn.onclick = () => {
        const [lat, lng, ntc, nen] = btn.dataset.gotoNearby.split("|");
        state.location = { name_tc: ntc, name_en: nen, lat: Number(lat), lng: Number(lng) };
        savePref("location", state.location);
        window.dispatchEvent(new CustomEvent("hktg:switch-tab", { detail: "nearby" }));
      };
    });
  } catch (err) {
    showToast(err.message);
  }
}
