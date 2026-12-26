import { api } from "../api.js";
import { pickLang, t } from "../i18n.js";
import { icon } from "../icons.js";
import { savePref, state } from "../state.js";
import {
  closeModal,
  esc,
  formatClock,
  formatEtaPrimary,
  openModal,
  openRouteDetailModal,
  renderOpBadge,
  renderRouteBadge,
  showToast,
} from "../ui.js";

export async function refreshBookmarksInPlace(container) {
  if (!container.querySelector("#bookmarks-list")) {
    await renderBookmarks(container, { forceRefresh: true });
    return;
  }
  const activeGroup = state.bookmarkGroups.find((g) => g.id === state.activeGroupId) || state.bookmarkGroups[0] || null;
  if (activeGroup) {
    await renderGroupBookmarks(container, activeGroup, true, { silent: true });
  }
}

export async function renderBookmarks(container, { forceRefresh = false } = {}) {
  try {
    const res = await api.listBookmarkGroups();
    state.bookmarkGroups = res.groups || [];
  } catch (err) {
    container.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
    return;
  }

  const groups = state.bookmarkGroups;
  if (!state.activeGroupId || !groups.some((g) => g.id === state.activeGroupId)) {
    const defId = state.defaultBookmarkGroupId;
    const lastId = state.lastBookmarkGroupId;
    if (defId && groups.some((g) => g.id === defId)) {
      state.activeGroupId = defId;
    } else if (lastId && groups.some((g) => g.id === lastId)) {
      state.activeGroupId = lastId;
    } else {
      state.activeGroupId = groups[0]?.id ?? null;
    }
  }
  const activeGroup = groups.find((g) => g.id === state.activeGroupId) || null;
  const isDefaultGroup = Boolean(activeGroup && state.defaultBookmarkGroupId === activeGroup.id);

  container.innerHTML = `
    <div class="card">
      <div class="row-between mb-8" style="flex-wrap:wrap;gap:6px">
        <div class="fw-700 row">${icon("star", 15)} <span>${esc(t("tab_bookmarks"))}</span></div>
        <div class="row">
          <button type="button" class="btn btn-sm" id="btn-add-group">${icon("plus", 14)} ${esc(t("bookmarks_add_group").replace(/^\+\s*/, ""))}</button>
          <button type="button" class="btn btn-sm" id="btn-export-bm">${icon("download", 14)} ${esc(t("bookmarks_export"))}</button>
          <button type="button" class="btn btn-sm" id="btn-import-bm">${icon("upload", 14)} ${esc(t("bookmarks_import"))}</button>
        </div>
      </div>

      <div class="chip-row">
        ${groups
          .map(
            (g) => `
          <button type="button" class="chip ${g.id === state.activeGroupId ? "active" : ""}" data-gid="${g.id}">
            ${state.defaultBookmarkGroupId === g.id ? `${icon("star", 11)} ` : ""}${esc(g.name)} (${(g.bookmarks || []).length})
          </button>`
          )
          .join("")}
      </div>

      ${
        activeGroup
          ? `<div class="row-between" style="flex-wrap:wrap;gap:6px">
              <span class="muted">${esc(activeGroup.name)} · ${(activeGroup.bookmarks || []).length} 項</span>
              <div class="row" style="flex-wrap:wrap">
                <button type="button" class="btn btn-sm ${isDefaultGroup ? "btn-primary" : ""}" id="btn-default-group">
                  ${icon(isDefaultGroup ? "check" : "star", 13)} ${esc(isDefaultGroup ? t("group_is_default") : t("group_set_default"))}
                </button>
                <button type="button" class="btn btn-sm" id="btn-rename-group">${icon("edit", 13)} ${esc(t("group_rename"))}</button>
                ${
                  groups.length > 1
                    ? `<button type="button" class="btn btn-sm btn-danger" id="btn-delete-group">${icon("trash", 13)} ${esc(t("group_delete"))}</button>`
                    : ""
                }
              </div>
            </div>`
          : ""
      }
    </div>

    <div id="bookmarks-list"></div>
  `;

  bindGroupControls(container, activeGroup);
  await renderGroupBookmarks(container, activeGroup, forceRefresh);
}

function bindGroupControls(container, activeGroup) {
  container.querySelectorAll("[data-gid]").forEach((btn) => {
    btn.onclick = () => {
      const id = Number(btn.dataset.gid);
      state.activeGroupId = id;
      state.lastBookmarkGroupId = id;
      savePref("last_bm_group_id", id);
      renderBookmarks(container);
    };
  });

  container.querySelector("#btn-add-group").onclick = () => {
    openModal(
      `
      <div class="row-between mb-8">
        <h3 style="margin:0;font-size:15px;font-weight:600">${esc(t("bookmarks_add_group"))}</h3>
        <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
      </div>
      <input id="new-group-name" class="input mb-8" placeholder="例如：返學、週末逛街" />
      <div class="row" style="justify-content:flex-end">
        <button type="button" class="btn" id="btn-cancel">${esc(t("cancel"))}</button>
        <button type="button" class="btn btn-primary" id="btn-save">${esc(t("save"))}</button>
      </div>
      `,
      (sheet) => {
        sheet.querySelector("#modal-close").onclick = closeModal;
        sheet.querySelector("#btn-cancel").onclick = closeModal;
        sheet.querySelector("#btn-save").onclick = async () => {
          const name = sheet.querySelector("#new-group-name").value.trim();
          if (!name) return;
          const g = await api.createBookmarkGroup(name);
          state.activeGroupId = g.id;
          closeModal();
          renderBookmarks(container);
        };
      }
    );
  };

  if (activeGroup) {
    const defBtn = container.querySelector("#btn-default-group");
    if (defBtn) {
      defBtn.onclick = () => {
        if (state.defaultBookmarkGroupId === activeGroup.id) {
          state.defaultBookmarkGroupId = null;
          savePref("default_bm_group_id", null);
          showToast(t("group_default_cleared"));
        } else {
          state.defaultBookmarkGroupId = activeGroup.id;
          savePref("default_bm_group_id", activeGroup.id);
          showToast(t("group_default_saved"));
        }
        renderBookmarks(container);
      };
    }

    const renBtn = container.querySelector("#btn-rename-group");
    if (renBtn) {
      renBtn.onclick = () => {
        openModal(
          `
          <div class="row-between mb-8">
            <h3 style="margin:0;font-size:15px;font-weight:600">${esc(t("group_rename"))}</h3>
            <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
          </div>
          <input id="rename-group-input" class="input mb-8" value="${esc(activeGroup.name)}" />
          <div class="row" style="justify-content:flex-end">
            <button type="button" class="btn" id="btn-cancel">${esc(t("cancel"))}</button>
            <button type="button" class="btn btn-primary" id="btn-save">${esc(t("save"))}</button>
          </div>
          `,
          (sheet) => {
            sheet.querySelector("#modal-close").onclick = closeModal;
            sheet.querySelector("#btn-cancel").onclick = closeModal;
            sheet.querySelector("#btn-save").onclick = async () => {
              const name = sheet.querySelector("#rename-group-input").value.trim();
              if (!name) return;
              await api.updateBookmarkGroup(activeGroup.id, { name });
              closeModal();
              renderBookmarks(container);
            };
          }
        );
      };
    }

    const delBtn = container.querySelector("#btn-delete-group");
    if (delBtn) {
      delBtn.onclick = async () => {
        await api.deleteBookmarkGroup(activeGroup.id);
        if (state.defaultBookmarkGroupId === activeGroup.id) {
          state.defaultBookmarkGroupId = null;
          savePref("default_bm_group_id", null);
        }
        if (state.lastBookmarkGroupId === activeGroup.id) {
          state.lastBookmarkGroupId = null;
          savePref("last_bm_group_id", null);
        }
        state.activeGroupId = null;
        renderBookmarks(container);
      };
    }
  }

  container.querySelector("#btn-export-bm").onclick = async () => {
    try {
      const data = await api.exportBookmarks();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "hktg-bookmarks.json";
      a.click();
      URL.revokeObjectURL(url);
      showToast("已匯出 hktg-bookmarks.json");
    } catch (err) {
      showToast(err.message);
    }
  };

  container.querySelector("#btn-import-bm").onclick = () => {
    openModal(
      `
      <div class="row-between mb-8">
        <h3 style="margin:0;font-size:15px;font-weight:600">${esc(t("bookmarks_import"))}</h3>
        <button type="button" class="btn-icon" id="modal-close" aria-label="Close">${icon("close", 16)}</button>
      </div>
      <div class="mb-8">
        <input type="file" id="import-file" accept=".json,application/json" class="input mb-8" />
        <textarea id="import-json-text" class="input" rows="6" placeholder="或直接貼上匯出嘅 JSON 內容..."></textarea>
      </div>
      <label class="row mb-8 small">
        <input type="checkbox" id="import-replace" />
        <span>覆蓋現有分組（唔剔則合併）</span>
      </label>
      <div class="row" style="justify-content:flex-end">
        <button type="button" class="btn" id="btn-cancel">${esc(t("cancel"))}</button>
        <button type="button" class="btn btn-primary" id="btn-do-import">${esc(t("bookmarks_import"))}</button>
      </div>
      `,
      (sheet) => {
        sheet.querySelector("#modal-close").onclick = closeModal;
        sheet.querySelector("#btn-cancel").onclick = closeModal;
        sheet.querySelector("#import-file").onchange = async (e) => {
          const f = e.target.files?.[0];
          if (f) {
            sheet.querySelector("#import-json-text").value = await f.text();
          }
        };
        sheet.querySelector("#btn-do-import").onclick = async () => {
          try {
            const parsed = JSON.parse(sheet.querySelector("#import-json-text").value);
            const replace = sheet.querySelector("#import-replace").checked;
            const res = await api.importBookmarks(parsed, replace);
            showToast(`已匯入 ${res.imported_bookmarks} 個收藏`);
            closeModal();
            renderBookmarks(container);
          } catch (err) {
            showToast(err.message);
          }
        };
      }
    );
  };
}

async function renderGroupBookmarks(container, group, forceRefresh, { silent = false } = {}) {
  const listEl = container.querySelector("#bookmarks-list");
  if (!listEl) return;
  const items = group?.bookmarks || [];
  if (!items.length) {
    listEl.innerHTML = `<div class="card empty-state"><div class="big-ico">${icon("star", 28)}</div><div>${esc(t("bookmarks_empty_group"))}</div></div>`;
    return;
  }

  if (!silent) {
    listEl.innerHTML = `<div class="empty-state">${esc(t("loading"))}</div>`;
  }

  const stopItems = items.filter((b) => b.kind === "stop_route");
  const transferItems = items.filter((b) => b.kind === "transfer");

  const etaByKey = new Map();
  if (stopItems.length) {
    try {
      const res = await api.batchEta(
        stopItems.map((b) => ({
          operator: b.payload.operator,
          route_key: b.payload.route_key,
          stop_id: b.payload.stop_id,
        })),
        forceRefresh
      );
      for (const r of res.results || []) {
        etaByKey.set(`${r.operator}|${r.route_key}|${r.stop_id}`, r.etas || []);
      }
    } catch {
      // ignore
    }
  }

  const transferEvalMap = new Map();
  await Promise.all(
    transferItems.map(async (b) => {
      try {
        const ev = await api.transferEvaluate(
          b.payload.legs || [],
          b.payload.transfers || [],
          b.payload.mode || "before_boarding",
          forceRefresh
        );
        transferEvalMap.set(b.id, ev);
      } catch {
        transferEvalMap.set(b.id, null);
      }
    })
  );

  listEl.innerHTML = items
    .map((b) => {
      if (b.kind === "stop_route") {
        const p = b.payload;
        const etas = etaByKey.get(`${p.operator}|${p.route_key}|${p.stop_id}`) || [];
        const first = etas[0] || null;
        const rest = etas.slice(1, 3);
        const dest = pickLang(p.dest_tc, p.dest_en);
        const sname = pickLang(p.stop_name_tc, p.stop_name_en);

        return `
          <article class="card">
            <div class="eta-row" style="border-top:none;padding:0">
              <div class="eta-route-info" data-open-bm-route="${esc(p.operator)}|${esc(p.route_key)}|${esc(p.stop_id)}">
                ${renderRouteBadge(p.operator, p.route_code, p.color)}
                <div class="eta-dest">
                  <div class="row" style="gap:5px">
                    ${renderOpBadge(p.operator)}
                    <span class="eta-dest-main">${esc(t("to_dest"))} ${esc(dest)}</span>
                  </div>
                  <div class="eta-dest-sub">${esc(sname)}</div>
                </div>
              </div>
              <div class="eta-times">
                <div>
                  ${formatEtaPrimary(first)}
                  ${
                    rest.length
                      ? `<div class="eta-sub-pills">${rest
                          .map((e) => `<span class="eta-sub-pill">${e.eta_min === null ? "-" : `${e.eta_min}${t("min_short")}`}</span>`)
                          .join("")}</div>`
                      : ""
                  }
                </div>
                <button type="button" class="btn-icon" data-del-bm="${b.id}" title="Delete">${icon("trash", 15)}</button>
              </div>
            </div>
          </article>
        `;
      }

      const p = b.payload;
      const ev = transferEvalMap.get(b.id);
      const j0 = ev?.journeys?.[0] || null;
      const legBadges = (p.legs || [])
        .map((l) => renderRouteBadge(l.operator, l.route_code || l.route_key.split(":")[0], l.color))
        .join(`<span class="muted">→</span>`);

      let summaryHtml = `<div class="muted">${esc(t("no_eta"))}</div>`;
      if (j0) {
        const bmMode = p.mode || "before_boarding";
        const isDirect = Boolean(j0.is_direct) || (p.legs || []).length === 1;
        const firstIso = bmMode === "on_board" ? j0.legs?.[0]?.alight_eta_iso : j0.legs?.[0]?.board_eta_iso;
        const lastLeg = j0.legs?.[j0.legs.length - 1];
        const lastIso = j0.final_alight_eta_iso || lastLeg?.board_eta_iso;
        const hasFinalDest = Boolean(j0.final_alight_eta_iso);
        const startLabel = bmMode === "on_board" ? t("arrive_transfer_short") : t("first_leg_short");
        const endLabel = hasFinalDest ? t("arrive_dest_short") : t("last_leg_board_short");
        const clockRange = firstIso
          ? lastIso
            ? isDirect && bmMode === "on_board"
              ? `${t("arrive_dest_full")} ${formatClock(firstIso)}`
              : `${startLabel} ${formatClock(firstIso)} → ${endLabel} ${lastLeg?.estimated ? "~" : ""}${formatClock(lastIso)}`
            : `${startLabel} ${formatClock(firstIso)} → ${t("status_no_eta")}`
          : "";
        const totalWaitText =
          j0.total_transfer_wait_min !== null && j0.total_transfer_wait_min !== undefined
            ? `${j0.has_estimated ? t("approx_prefix") : ""}${j0.total_transfer_wait_min} ${t("min")}`
            : t("no_eta");
        const journeyChip =
          j0.total_journey_min != null
            ? `<span class="tl-journey-pill mono">${esc(t("total_journey", { m: j0.total_journey_min }))}</span>`
            : "";

        if (isDirect) {
          const leg0 = j0.legs?.[0];
          const inMin = bmMode === "on_board" ? leg0?.alight_in_min : leg0?.board_in_min;
          const primaryCountdown =
            inMin != null ? (inMin <= 0 ? t("arriving") : `${inMin} ${t("min")}`) : t("no_eta");
          const boardStopName = pickLang(p.legs?.[0]?.board_stop_name_tc, p.legs?.[0]?.board_stop_name_en);
          const alightStopName = pickLang(p.legs?.[0]?.alight_stop_name_tc, p.legs?.[0]?.alight_stop_name_en);
          summaryHtml = `
            <div class="bm-transfer-summary">
              <div class="row-between small" style="flex-wrap:wrap;gap:6px">
                <span class="fw-700 row" style="gap:5px">${icon("clock", 13)} <span>${esc(bmMode === "on_board" ? t("onboard_direct_label") : t("direct_ride_label"))}</span></span>
                <span class="row" style="gap:6px">
                  ${journeyChip}
                  <span class="fw-700 mono" style="color:var(--accent)">${esc(primaryCountdown)}</span>
                </span>
              </div>
              ${clockRange ? `<div class="tl-summary-sub mono">${esc(clockRange)}</div>` : ""}
              ${boardStopName || alightStopName ? `<div class="muted small">${esc(boardStopName)}${alightStopName ? ` → ${esc(alightStopName)}` : ""}</div>` : ""}
            </div>
          `;
        } else {
          const headerStrip = `
            <div class="bm-transfer-summary">
              <div class="row-between small" style="flex-wrap:wrap;gap:6px">
                <span class="fw-700 row" style="gap:5px">${icon("clock", 13)} <span>${esc(t("total_wait"))}</span></span>
                <span class="row" style="gap:6px">
                  ${journeyChip}
                  <span class="fw-700 mono" style="color:var(--accent)">${esc(totalWaitText)}</span>
                </span>
              </div>
              ${clockRange ? `<div class="tl-summary-sub mono">${esc(clockRange)}</div>` : ""}
            </div>
          `;

          const segHtml = (j0.transfers || [])
            .map((tr, i) => {
              const stText = t(`status_${tr.status}`);
              const waitText =
                tr.wait_min !== null
                  ? `${tr.estimated ? t("approx_prefix") : ""}${t("wait_transfer")} ${tr.wait_min} ${t("min")}`
                  : stText;
              const prevAlightIso = j0.legs?.[i]?.alight_eta_iso;
              const walkCompact = t("walk_to_clock_compact", {
                m: tr.walk_min,
                unit: t("min_short"),
                clock: formatClock(tr.ready_iso),
              });
              const caughtPart = tr.caught_eta_iso
                ? ` → ${tr.estimated ? t("est_bus_short") : t("caught_bus_short")} ${formatClock(tr.caught_eta_iso)}`
                : "";
              return `
                <div class="tl-wait-box ${esc(tr.status)}" style="margin:6px 0;padding:8px 10px">
                  <div class="row-between">
                    <span class="fw-700 small">${esc(t("leg_n", { n: i + 1 }))} → ${esc(t("leg_n", { n: i + 2 }))}</span>
                    <span class="fw-700">${esc(waitText)} · ${esc(stText)}</span>
                  </div>
                  <div class="small mono" style="opacity:0.9;margin-top:2px">
                    ${prevAlightIso ? `${esc(t("arrive_transfer_short"))} ${esc(formatClock(prevAlightIso))} · ` : ""}${esc(walkCompact)}${esc(caughtPart)}
                  </div>
                </div>
              `;
            })
            .join("");

          summaryHtml = `${headerStrip}${segHtml}`;
        }
      }

      return `
        <article class="card">
          <div class="row-between mb-8">
            <div>
              <div class="fw-700 row">${icon("transfer", 14)} <span>${esc(b.title)}</span></div>
              <div class="row" style="margin-top:6px;flex-wrap:wrap">${legBadges}</div>
            </div>
            <div class="row">
              <button type="button" class="btn btn-sm btn-primary" data-open-transfer="${b.id}">${esc(t("open_in_transfer"))}</button>
              <button type="button" class="btn-icon" data-del-bm="${b.id}" title="Delete">${icon("trash", 15)}</button>
            </div>
          </div>
          ${summaryHtml}
        </article>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-open-bm-route]").forEach((el) => {
    el.onclick = () => {
      const [op, rk, sid] = el.dataset.openBmRoute.split("|");
      openRouteDetailModal(op, rk, sid);
    };
  });

  listEl.querySelectorAll("[data-del-bm]").forEach((btn) => {
    btn.onclick = async () => {
      await api.deleteBookmark(Number(btn.dataset.delBm));
      showToast(t("bookmarks_deleted"));
      renderBookmarks(container);
    };
  });

  listEl.querySelectorAll("[data-open-transfer]").forEach((btn) => {
    btn.onclick = () => {
      const bm = items.find((x) => x.id === Number(btn.dataset.openTransfer));
      if (!bm) return;
      window.dispatchEvent(new CustomEvent("hktg:load-transfer-bookmark", { detail: bm.payload }));
    };
  });
}
