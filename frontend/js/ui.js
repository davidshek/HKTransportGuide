import { api } from "./api.js";
import { opLabel, pickLang, t } from "./i18n.js";
import { state } from "./state.js";

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function routeColor(operator, customColor) {
  if (customColor) return customColor;
  switch (operator) {
    case "KMB": return "#e31837";
    case "CTB": return "#f5b700";
    case "GMB": return "#009b4d";
    case "MTR": return "#0075c2";
    case "LRT": return "#c88a04";
    case "MTR_BUS": return "#1d4ed8";
    default: return "#334155";
  }
}

export function routeTextColor(operator, customColor) {
  if (operator === "CTB" && !customColor) return "#162447";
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
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.classList.add("hidden");
  root.innerHTML = "";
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
          <span>📁 ${esc(g.name)}</span>
          <span class="muted">${(g.bookmarks || []).length}</span>
        </button>`
    )
    .join("");

  openModal(
    `
    <div class="row-between mb-8">
      <h3 style="margin:0">${esc(t("choose_group"))}</h3>
      <button type="button" class="btn-icon" id="modal-close">✕</button>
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

export async function openRouteDetailModal(operator, routeKey, highlightStopId = null) {
  openModal(
    `
    <div class="row-between mb-8">
      <h3 style="margin:0">${esc(t("loading"))}</h3>
      <button type="button" class="btn-icon" id="modal-close">✕</button>
    </div>
    `,
    (sheet) => {
      sheet.querySelector("#modal-close").onclick = closeModal;
    }
  );

  try {
    const res = await api.routeStops(operator, routeKey);
    const route = res.route;
    const stops = res.stops || [];
    const dest = pickLang(route.dest_tc, route.dest_en);
    const orig = pickLang(route.orig_tc, route.orig_en);
    const color = route.extra?.color || null;

    const stopsHtml = stops
      .map(
        (s) => `
      <div class="eta-row" data-stop-id="${esc(s.stop_id)}" style="${s.stop_id === highlightStopId ? "background:var(--accent-soft);padding-left:6px;padding-right:6px;border-radius:8px;" : ""}">
        <div class="eta-route-info" data-load-stop-eta="${esc(s.stop_id)}">
          <span class="muted mono" style="min-width:22px">${s.seq}.</span>
          <div class="eta-dest">
            <div class="eta-dest-main">${esc(pickLang(s.name_tc, s.name_en))}</div>
            <div class="eta-dest-sub" id="modal-eta-${esc(s.stop_id)}">${state.lang === "en" ? "Tap to check ETA" : "點擊查看實時到站"}</div>
          </div>
        </div>
        <button type="button" class="btn-icon" data-bm-stop="${esc(s.stop_id)}" data-bm-name-tc="${esc(s.name_tc)}" data-bm-name-en="${esc(s.name_en)}" title="Bookmark">⭐</button>
      </div>
    `
      )
      .join("");

    openModal(
      `
      <div class="row-between mb-8">
        <div class="row">
          ${renderOpBadge(operator)}
          ${renderRouteBadge(operator, route.route_code, color)}
          <div>
            <div class="fw-700">${esc(t("to_dest"))} ${esc(dest)}</div>
            <div class="muted">${esc(orig)} → ${esc(dest)}</div>
          </div>
        </div>
        <button type="button" class="btn-icon" id="modal-close">✕</button>
      </div>
      <div class="row mb-8">
        <button type="button" class="btn btn-primary btn-sm" id="btn-start-transfer">🔀 ${esc(t("use_for_transfer"))}</button>
      </div>
      <div>${stopsHtml || `<div class="muted">${esc(t("no_eta"))}</div>`}</div>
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

        async function loadStopEta(sid) {
          const target = sheet.querySelector(`#modal-eta-${CSS.escape(sid)}`);
          if (!target) return;
          target.textContent = t("loading");
          try {
            const r = await api.batchEta([{ operator, route_key: res.route_key, stop_id: sid }]);
            const etas = r.results?.[0]?.etas || [];
            if (!etas.length) {
              target.textContent = t("no_eta");
              return;
            }
            target.innerHTML = etas
              .slice(0, 3)
              .map((e) => {
                const m = e.eta_min === null ? t("no_eta") : e.eta_min <= 0 ? t("arriving") : `${e.eta_min} ${t("min")}`;
                const plat = e.platform ? ` (${t("platform")} ${e.platform})` : "";
                return `<span class="eta-sub-pill" style="margin-right:4px;color:var(--accent);font-weight:700">${esc(m)}${esc(plat)}</span>`;
              })
              .join("");
          } catch {
            target.textContent = t("no_eta");
          }
        }

        sheet.querySelectorAll("[data-load-stop-eta]").forEach((el) => {
          el.onclick = () => loadStopEta(el.dataset.loadStopEta);
        });

        if (highlightStopId) {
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
  } catch (err) {
    showToast(err.message);
    closeModal();
  }
}
