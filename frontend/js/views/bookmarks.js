import { api } from "../api.js";
import { opLabel, pickLang, t } from "../i18n.js";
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

let lastEtaByKey = new Map();
let lastTransferEvalMap = new Map();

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

export async function renderBookmarks(container, { forceRefresh = false, reuseCachedEtas = false } = {}) {
  if (!reuseCachedEtas || !state.bookmarkGroups.length) {
    try {
      const res = await api.listBookmarkGroups();
      state.bookmarkGroups = res.groups || [];
    } catch (err) {
      container.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
      return;
    }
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
  const editMode = Boolean(state.bookmarksEditMode);

  container.innerHTML = `
    <div class="card bm-toolbar-card">
      <div class="bm-toolbar-row">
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
        <button type="button" class="btn btn-sm ${editMode ? "btn-primary" : ""}" id="btn-toggle-bm-manage" style="flex-shrink:0">
          ${icon(editMode ? "check" : "sliders", 13)} ${esc(editMode ? t("done_manage") : t("manage_bookmarks"))}
        </button>
      </div>

      ${
        editMode
          ? `
        <div class="bm-manage-drawer">
          <div class="row-wrap">
            ${
              activeGroup
                ? `
              <button type="button" class="btn btn-sm ${isDefaultGroup ? "btn-primary" : ""}" id="btn-default-group">
                ${icon(isDefaultGroup ? "check" : "star", 13)} ${esc(isDefaultGroup ? t("group_is_default") : t("group_set_default"))}
              </button>
              <button type="button" class="btn btn-sm" id="btn-rename-group">${icon("edit", 13)} ${esc(t("group_rename"))}</button>
              ${
                groups.length > 1
                  ? `<button type="button" class="btn btn-sm btn-danger" id="btn-delete-group">${icon("trash", 13)} ${esc(t("group_delete"))}</button>`
                  : ""
              }
            `
                : ""
            }
          </div>
          <div class="row-wrap">
            <button type="button" class="btn btn-sm" id="btn-add-group">${icon("plus", 13)} ${esc(t("bookmarks_add_group").replace(/^\+\s*/, ""))}</button>
            <button type="button" class="btn btn-sm" id="btn-export-bm">${icon("download", 13)} ${esc(t("bookmarks_export"))}</button>
            <button type="button" class="btn btn-sm" id="btn-import-bm">${icon("upload", 13)} ${esc(t("bookmarks_import"))}</button>
          </div>
        </div>
      `
          : ""
      }
    </div>

    <div id="bookmarks-list"></div>
  `;

  bindGroupControls(container, activeGroup);
  if (reuseCachedEtas && activeGroup) {
    paintBookmarkRows(container, activeGroup, lastEtaByKey, lastTransferEvalMap);
  } else {
    await renderGroupBookmarks(container, activeGroup, forceRefresh);
  }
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

  const manageBtn = container.querySelector("#btn-toggle-bm-manage");
  if (manageBtn) {
    manageBtn.onclick = () => {
      state.bookmarksEditMode = !state.bookmarksEditMode;
      renderBookmarks(container, { reuseCachedEtas: true });
    };
  }

  const addBtn = container.querySelector("#btn-add-group");
  if (addBtn) {
    addBtn.onclick = () => {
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
  }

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

  const exportBtn = container.querySelector("#btn-export-bm");
  if (exportBtn) {
    exportBtn.onclick = async () => {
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
  }

  const importBtn = container.querySelector("#btn-import-bm");
  if (importBtn) {
    importBtn.onclick = () => {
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

  const rideOverrides = (() => {
    try {
      return JSON.parse(localStorage.getItem("hktg_ride_overrides_v1") || "{}");
    } catch {
      return {};
    }
  })();

  const transferEvalMap = new Map();
  await Promise.all(
    transferItems.map(async (b) => {
      try {
        const evalLegs = (b.payload.legs || []).map((l) => {
          if (String(l.operator || "").toUpperCase() !== "MTR") return l;
          const memKey = `MTR:${l.route_key}:${l.board_stop_id || "*"}->${l.alight_stop_id || ""}`;
          const hasOverride = typeof rideOverrides[memKey] === "number";
          return { ...l, manual_ride: Boolean(l.manual_ride || hasOverride) };
        });
        const ev = await api.transferEvaluate(
          evalLegs,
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

  lastEtaByKey = etaByKey;
  lastTransferEvalMap = transferEvalMap;
  paintBookmarkRows(container, group, etaByKey, transferEvalMap);
}

function paintBookmarkRows(container, group, etaByKey, transferEvalMap) {
  const listEl = container.querySelector("#bookmarks-list");
  if (!listEl) return;
  const items = group?.bookmarks || [];
  if (!items.length) {
    listEl.innerHTML = `<div class="card empty-state"><div class="big-ico">${icon("star", 28)}</div><div>${esc(t("bookmarks_empty_group"))}</div></div>`;
    return;
  }

  const editMode = Boolean(state.bookmarksEditMode);

  const rowsHtml = items
    .map((b, idx) => {
      const reorderControlsHtml = editMode
        ? `
          <div class="bm-reorder-controls">
            <button type="button" class="btn-icon" data-move-up="${b.id}" title="${esc(t("move_up"))}" ${idx === 0 ? "disabled" : ""}>${icon("arrowUp", 14)}</button>
            <button type="button" class="btn-icon" data-move-down="${b.id}" title="${esc(t("move_down"))}" ${idx === items.length - 1 ? "disabled" : ""}>${icon("arrowDown", 14)}</button>
            <button type="button" class="btn-icon" data-del-bm="${b.id}" title="${esc(t("group_delete"))}">${icon("trash", 14)}</button>
          </div>
        `
        : "";

      if (b.kind === "stop_route") {
        const p = b.payload;
        const etas = etaByKey.get(`${p.operator}|${p.route_key}|${p.stop_id}`) || [];
        const first = etas[0] || null;
        const rest = etas.slice(1, 3);
        const dest = pickLang(p.dest_tc, p.dest_en);
        const sname = pickLang(p.stop_name_tc, p.stop_name_en);
        const isJoint = Boolean(first?.joint_operated);
        const subTimes = rest
          .map((e) => {
            const mStr = e.eta_min === null ? "-" : e.eta_min <= 0 ? t("arriving") : `${e.eta_min}${t("min_short")}`;
            return e.joint_operated && e.eta_operator ? `${mStr} ${opLabel(e.eta_operator)}` : mStr;
          })
          .join(" · ");

        return `
          <div class="bm-row">
            <div class="bm-row-main" data-open-bm-route="${esc(p.operator)}|${esc(p.route_key)}|${esc(p.stop_id)}">
              <div class="bm-badges-mini">${renderRouteBadge(p.operator, p.route_code, p.color)}</div>
              <div class="bm-row-text">
                <div class="bm-row-title">${esc(t("to_dest"))} ${esc(dest)}${isJoint ? ` · ${esc(t("joint_badge"))}` : ""}</div>
                <div class="bm-row-sub">${esc(sname)}${isJoint && first?.eta_operator ? ` · ${esc(opLabel(first.eta_operator))}` : ""}</div>
              </div>
            </div>
            ${
              editMode
                ? reorderControlsHtml
                : `
              <div class="bm-row-right">
                ${formatEtaPrimary(first)}
                ${subTimes ? `<div class="bm-eta-sub mono">${esc(subTimes)}</div>` : ""}
              </div>
            `
            }
          </div>
        `;
      }

      const p = b.payload;
      const ev = transferEvalMap.get(b.id);
      const j0 = ev?.journeys?.[0] || null;
      const bmMode = p.mode || "before_boarding";
      const isDirect = Boolean(j0?.is_direct) || (p.legs || []).length === 1;
      const legBadges = (p.legs || [])
        .map((l) => renderRouteBadge(l.operator, l.route_code || l.route_key.split(":")[0], l.color))
        .join(`<span class="muted" style="font-size:11px">→</span>`);

      let titleLine = b.title;
      let subLine = t("no_eta");
      let rightBig = `<span class="bm-eta-big bad">${esc(t("no_eta"))}</span>`;
      let rightSub = "";

      if (isDirect) {
        const lp0 = p.legs?.[0] || {};
        const boardStopName = pickLang(lp0.board_stop_name_tc, lp0.board_stop_name_en);
        const alightStopName = pickLang(lp0.alight_stop_name_tc, lp0.alight_stop_name_en);
        titleLine =
          alightStopName
            ? `${boardStopName && bmMode === "before_boarding" ? `${boardStopName} → ` : ""}${alightStopName}`
            : b.title;
        if (j0) {
          const leg0 = j0.legs?.[0];
          const firstIso = bmMode === "on_board" ? leg0?.alight_eta_iso : leg0?.board_eta_iso;
          const endIso = j0.final_alight_eta_iso;
          const inMin = bmMode === "on_board" ? leg0?.alight_in_min : leg0?.board_in_min;
          subLine =
            firstIso && endIso && bmMode === "before_boarding"
              ? `${formatClock(firstIso)} → ${formatClock(endIso)}${j0.total_journey_min ? ` · ${j0.total_journey_min}${t("min_short")}` : ""}`
              : firstIso
              ? `${t("arrive_dest_short")} ${formatClock(firstIso)}`
              : t("no_eta");
          rightBig =
            inMin != null
              ? `<span class="bm-eta-big ${inMin <= 0 ? "smooth" : "accent"}">${inMin <= 0 ? esc(t("arriving")) : `${inMin}${esc(t("min_short"))}`}</span>`
              : `<span class="bm-eta-big bad">${esc(t("no_eta"))}</span>`;
          rightSub = t("direct_short");
        }
      } else {
        const firstSegTransferStop = pickLang(p.legs?.[0]?.alight_stop_name_tc, p.legs?.[0]?.alight_stop_name_en);
        const finalStopName = pickLang(
          p.legs?.[p.legs.length - 1]?.alight_stop_name_tc,
          p.legs?.[p.legs.length - 1]?.alight_stop_name_en
        );
        titleLine =
          firstSegTransferStop
            ? `${firstSegTransferStop}${finalStopName ? ` → ${finalStopName}` : ""}`
            : b.title;

        if (j0) {
          const firstIso = bmMode === "on_board" ? j0.legs?.[0]?.alight_eta_iso : j0.legs?.[0]?.board_eta_iso;
          const lastLeg = j0.legs?.[j0.legs.length - 1];
          const endIso = j0.final_alight_eta_iso || lastLeg?.board_eta_iso;
          const tr0 = j0.transfers?.[0];
          const failSeg = (j0.transfers || []).find((x) =>
            ["no_eta", "after_last_bus", "before_first_bus"].includes(x.status)
          );
          const displaySeg = j0.total_transfer_wait_min == null && failSeg ? failSeg : tr0;
          const statusCls =
            displaySeg?.status === "smooth"
              ? "smooth"
              : displaySeg?.status === "tight"
              ? "tight"
              : ["no_eta", "after_last_bus", "before_first_bus"].includes(displaySeg?.status)
              ? "bad"
              : "accent";

          subLine =
            firstIso && endIso
              ? `${formatClock(firstIso)} → ${lastLeg?.estimated ? "~" : ""}${formatClock(endIso)}${displaySeg ? ` · ${t(`status_${displaySeg.status}`)}` : ""}`
              : displaySeg
              ? t(`status_${displaySeg.status}`)
              : t("no_eta");

          if (j0.total_transfer_wait_min !== null && j0.total_transfer_wait_min !== undefined) {
            rightBig = `<span class="bm-eta-big ${statusCls}">${esc(t("wait_short"))} ${j0.has_estimated ? "~" : ""}${j0.total_transfer_wait_min}${esc(t("min_short"))}</span>`;
            rightSub = j0.total_journey_min != null ? t("total_journey", { m: j0.total_journey_min }) : "";
          } else {
            rightBig = `<span class="bm-eta-big bad">${esc(displaySeg ? t(`status_${displaySeg.status}`) : t("no_eta"))}</span>`;
            rightSub =
              displaySeg?.status === "before_first_bus" && displaySeg.first_bus
                ? t("first_bus_short", { t: displaySeg.first_bus })
                : "";
          }
        }
      }

      const isLongChain = !isDirect && (p.legs || []).length >= 3;
      return `
        <div class="bm-row">
          <div class="bm-row-main${isLongChain ? " bm-row-stacked" : ""}" data-open-transfer="${b.id}">
            <div class="bm-badges-mini">${legBadges}</div>
            <div class="bm-row-text">
              <div class="bm-row-title">${esc(titleLine)}</div>
              <div class="bm-row-sub mono">${esc(subLine)}</div>
            </div>
          </div>
          ${
            editMode
              ? reorderControlsHtml
              : `
            <div class="bm-row-right">
              ${rightBig}
              ${rightSub ? `<div class="bm-eta-sub mono">${esc(rightSub)}</div>` : ""}
            </div>
          `
          }
        </div>
      `;
    })
    .join("");

  listEl.innerHTML = `<section class="card bm-list-card">${rowsHtml}</section>`;

  listEl.querySelectorAll("[data-open-bm-route]").forEach((el) => {
    el.onclick = () => {
      if (state.bookmarksEditMode) return;
      const [op, rk, sid] = el.dataset.openBmRoute.split("|");
      openRouteDetailModal(op, rk, sid);
    };
  });

  listEl.querySelectorAll("[data-open-transfer]").forEach((el) => {
    el.onclick = () => {
      if (state.bookmarksEditMode) return;
      const bm = items.find((x) => x.id === Number(el.dataset.openTransfer));
      if (!bm) return;
      window.dispatchEvent(new CustomEvent("hktg:load-transfer-bookmark", { detail: bm.payload }));
    };
  });

  const moveItem = async (bmId, delta) => {
    const idx = items.findIndex((x) => x.id === bmId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= items.length) return;
    const copy = [...items];
    const [moved] = copy.splice(idx, 1);
    copy.splice(targetIdx, 0, moved);
    group.bookmarks = copy;
    paintBookmarkRows(container, group, etaByKey, transferEvalMap);
    try {
      await api.reorderBookmarks(
        group.id,
        copy.map((x) => x.id)
      );
    } catch (err) {
      showToast(err.message);
    }
  };

  listEl.querySelectorAll("[data-move-up]").forEach((btn) => {
    btn.onclick = () => moveItem(Number(btn.dataset.moveUp), -1);
  });

  listEl.querySelectorAll("[data-move-down]").forEach((btn) => {
    btn.onclick = () => moveItem(Number(btn.dataset.moveDown), 1);
  });

  listEl.querySelectorAll("[data-del-bm]").forEach((btn) => {
    btn.onclick = async () => {
      await api.deleteBookmark(Number(btn.dataset.delBm));
      showToast(t("bookmarks_deleted"));
      renderBookmarks(container);
    };
  });
}
