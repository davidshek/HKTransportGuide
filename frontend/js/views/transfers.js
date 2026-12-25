import { api } from "../api.js";
import { pickLang, t } from "../i18n.js";
import { persistTransferDraft, state } from "../state.js";
import {
  esc,
  formatClock,
  openBookmarkPicker,
  renderOpBadge,
  renderRouteBadge,
  showToast,
} from "../ui.js";

let searchTimers = {};

export async function renderTransfers(container, { forceRefresh = false } = {}) {
  const tr = state.transfer;

  container.innerHTML = `
    <div class="card">
      <div class="row-between mb-8">
        <div class="fw-700">🔀 ${esc(t("transfer_title"))}</div>
      </div>

      <div class="mode-switch">
        <button type="button" class="mode-btn ${tr.mode === "before_boarding" ? "active" : ""}" data-mode="before_boarding">
          ${esc(t("mode_before"))}
        </button>
        <button type="button" class="mode-btn ${tr.mode === "on_board" ? "active" : ""}" data-mode="on_board">
          ${esc(t("mode_onboard"))}
        </button>
      </div>

      <div id="transfer-legs-wrap">
        ${tr.legs.map((leg, idx) => renderLegBuilder(leg, idx, tr.legs.length)).join("")}
      </div>

      <div class="row-between mt-8" style="flex-wrap:wrap;gap:6px">
        <button type="button" class="btn btn-sm" id="btn-add-leg">${esc(t("add_leg"))}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-find-overlap">
          🔎 ${esc(t("auto_transfer_points"))}
        </button>
      </div>
    </div>

    <div id="transfer-candidates-wrap"></div>
    <div id="transfer-result-wrap"></div>
  `;

  bindTransferBuilder(container);

  const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
  if (readyLegs.length >= 2) {
    if (!tr.candidates || forceRefresh) {
      await fetchAndRenderCandidates(container, forceRefresh);
    } else {
      renderCandidatesSection(container);
      if (tr.evaluation) {
        renderEvaluationSection(container);
      } else {
        await runEvaluation(container, forceRefresh);
      }
    }
  }
}

function renderLegBuilder(leg, idx, totalLegs) {
  const hasRoute = Boolean(leg.operator && leg.route_key && leg.route);
  const dest = hasRoute ? pickLang(leg.route.dest_tc, leg.route.dest_en) : "";
  const orig = hasRoute ? pickLang(leg.route.orig_tc, leg.route.orig_en) : "";
  const color = leg.route?.extra?.color || null;
  const needOriginStop = idx === 0 && state.transfer.mode === "before_boarding" && (leg.stops || []).length > 0;

  return `
    <div class="leg-box" data-leg-idx="${idx}">
      <div class="leg-header">
        <span class="leg-tag">${esc(t("leg_n", { n: idx + 1 }))}</span>
        <div class="row">
          ${hasRoute ? `<button type="button" class="btn btn-sm" data-clear-leg="${idx}">換路線</button>` : ""}
          ${totalLegs > 2 ? `<button type="button" class="btn-icon" data-remove-leg="${idx}" title="Remove">✕</button>` : ""}
        </div>
      </div>

      ${
        hasRoute
          ? `
            <div class="row mb-8">
              ${renderOpBadge(leg.operator)}
              ${renderRouteBadge(leg.operator, leg.route.route_code, color)}
              <div style="min-width:0">
                <div class="fw-700">${esc(t("to_dest"))} ${esc(dest)}</div>
                <div class="muted">${esc(orig)} → ${esc(dest)}</div>
              </div>
            </div>
            ${
              needOriginStop
                ? `
                <label class="muted small" style="display:block;margin-bottom:4px">${esc(t("select_board_stop"))}：</label>
                <select class="select" data-board-stop="${idx}">
                  ${leg.stops
                    .map(
                      (s) =>
                        `<option value="${esc(s.stop_id)}" ${s.stop_id === leg.board_stop_id ? "selected" : ""}>${s.seq}. ${esc(
                          pickLang(s.name_tc, s.name_en)
                        )}</option>`
                    )
                    .join("")}
                </select>
                `
                : ""
            }
          `
          : `
            <input class="input" data-leg-search="${idx}" placeholder="${esc(t("search_route_ph"))}" />
            <div id="leg-search-results-${idx}"></div>
          `
      }
    </div>
  `;
}

function bindTransferBuilder(container) {
  const tr = state.transfer;

  container.querySelectorAll("[data-mode]").forEach((btn) => {
    btn.onclick = () => {
      tr.mode = btn.dataset.mode;
      tr.evaluation = null;
      persistTransferDraft();
      renderTransfers(container);
    };
  });

  container.querySelector("#btn-add-leg").onclick = () => {
    if (tr.legs.length >= 4) {
      showToast("最多支援 4 程接駁");
      return;
    }
    tr.legs.push({ operator: "", route_key: "", route: null, stops: [], board_stop_id: "", ride_min: 10 });
    tr.candidates = null;
    tr.evaluation = null;
    persistTransferDraft();
    renderTransfers(container);
  };

  container.querySelectorAll("[data-remove-leg]").forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.removeLeg);
      tr.legs.splice(idx, 1);
      tr.candidates = null;
      tr.selectedPairs = {};
      tr.evaluation = null;
      persistTransferDraft();
      renderTransfers(container);
    };
  });

  container.querySelectorAll("[data-clear-leg]").forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.clearLeg);
      tr.legs[idx] = { operator: "", route_key: "", route: null, stops: [], board_stop_id: "", ride_min: 10 };
      tr.candidates = null;
      tr.evaluation = null;
      persistTransferDraft();
      renderTransfers(container);
    };
  });

  container.querySelectorAll("[data-board-stop]").forEach((sel) => {
    sel.onchange = () => {
      const idx = Number(sel.dataset.boardStop);
      tr.legs[idx].board_stop_id = sel.value;
      tr.candidates = null;
      tr.evaluation = null;
      persistTransferDraft();
      fetchAndRenderCandidates(container, false);
    };
  });

  container.querySelectorAll("[data-leg-search]").forEach((input) => {
    const idx = Number(input.dataset.legSearch);
    input.oninput = () => {
      clearTimeout(searchTimers[idx]);
      const q = input.value.trim();
      const box = container.querySelector(`#leg-search-results-${idx}`);
      if (!q) {
        if (box) box.innerHTML = "";
        return;
      }
      searchTimers[idx] = setTimeout(async () => {
        try {
          const res = await api.search(q);
          const routes = (res.routes || []).slice(0, 14);
          if (!box) return;
          if (!routes.length) {
            box.innerHTML = `<div class="muted mt-8">未搵到路線</div>`;
            return;
          }
          box.innerHTML = `
            <div class="search-dropdown">
              ${routes
                .map(
                  (r, i) => `
                <div class="search-option" data-pick-route="${i}">
                  ${renderOpBadge(r.operator)}
                  ${renderRouteBadge(r.operator, r.route_code, r.extra?.color || null)}
                  <div style="min-width:0">
                    <div class="fw-700 small">${esc(t("to_dest"))} ${esc(pickLang(r.dest_tc, r.dest_en))}</div>
                    <div class="muted">${esc(pickLang(r.orig_tc, r.orig_en))} → ${esc(pickLang(r.dest_tc, r.dest_en))}</div>
                  </div>
                </div>`
                )
                .join("")}
            </div>
          `;
          box.querySelectorAll("[data-pick-route]").forEach((el) => {
            el.onclick = async () => {
              const r = routes[Number(el.dataset.pickRoute)];
              box.innerHTML = `<div class="muted mt-8">${esc(t("loading"))}</div>`;
              try {
                const detail = await api.routeStops(r.operator, r.route_key);
                tr.legs[idx] = {
                  operator: r.operator,
                  route_key: detail.route_key,
                  route: detail.route,
                  stops: detail.stops || [],
                  board_stop_id: detail.stops?.[0]?.stop_id || "",
                  ride_min: 10,
                };
                tr.candidates = null;
                tr.evaluation = null;
                persistTransferDraft();
                renderTransfers(container);
              } catch (err) {
                showToast(err.message);
              }
            };
          });
        } catch {
          // ignore
        }
      }, 220);
    };
  });

  container.querySelector("#btn-find-overlap").onclick = () => {
    fetchAndRenderCandidates(container, true);
  };
}

async function fetchAndRenderCandidates(container, forceRefresh) {
  const tr = state.transfer;
  const validLegs = tr.legs.filter((l) => l.operator && l.route_key);
  if (validLegs.length < 2) {
    showToast("請先揀選最少 2 程路線");
    return;
  }

  const candWrap = container.querySelector("#transfer-candidates-wrap");
  if (candWrap) candWrap.innerHTML = `<div class="card empty-state">${esc(t("loading"))}</div>`;

  try {
    const res = await api.transferCandidates(
      validLegs.map((l) => ({
        operator: l.operator,
        route_key: l.route_key,
        board_stop_id: l.board_stop_id || undefined,
      })),
      350
    );
    tr.candidates = res;

    // Update hydrated stops back onto legs
    (res.legs || []).forEach((hl, idx) => {
      if (tr.legs[idx]) {
        tr.legs[idx].route_key = hl.route_key;
        tr.legs[idx].route = hl.route;
        tr.legs[idx].stops = hl.stops || [];
        if (!tr.legs[idx].board_stop_id && hl.stops?.length) {
          tr.legs[idx].board_stop_id = hl.stops[0].stop_id;
        }
      }
    });

    // Auto-select top candidate per segment if not already selected
    (res.segments || []).forEach((seg, segIdx) => {
      const cands = seg.candidates || [];
      if (cands.length) {
        const savedAlight = tr.legs[segIdx]?._savedAlightStopId;
        const savedNextBoard = tr.legs[segIdx + 1]?._savedBoardStopId;
        let matchedIdx = -1;
        if (savedAlight || savedNextBoard) {
          matchedIdx = cands.findIndex(
            (c) =>
              (!savedAlight || c.alight_stop.stop_id === savedAlight) &&
              (!savedNextBoard || c.board_stop.stop_id === savedNextBoard)
          );
        }
        const prevIdx = tr.selectedPairs[segIdx];
        const chosenIdx =
          matchedIdx >= 0 ? matchedIdx : prevIdx !== undefined && prevIdx < cands.length ? prevIdx : 0;
        tr.selectedPairs[segIdx] = chosenIdx;
        const chosen = cands[chosenIdx];
        if (tr.legs[segIdx] && !tr.legs[segIdx]._rideTouched) {
          tr.legs[segIdx].ride_min = chosen.estimated_ride_min || 10;
        }
        if (tr.walkOverrides[segIdx] === undefined) {
          tr.walkOverrides[segIdx] = chosen.estimated_walk_min || 2;
        }
      }
    });

    // Re-render boarding stop dropdown if stops just loaded
    const leg0Select = container.querySelector('[data-board-stop="0"]');
    if (!leg0Select && tr.mode === "before_boarding" && tr.legs[0]?.stops?.length) {
      renderTransfers(container, { forceRefresh: false });
      return;
    }

    renderCandidatesSection(container);
    await runEvaluation(container, forceRefresh);
  } catch (err) {
    if (candWrap) candWrap.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
  }
}

function renderCandidatesSection(container) {
  const tr = state.transfer;
  const wrap = container.querySelector("#transfer-candidates-wrap");
  if (!wrap || !tr.candidates) return;

  const segs = tr.candidates.segments || [];
  let allHaveMatch = true;

  wrap.innerHTML = segs
    .map((seg, segIdx) => {
      const cands = seg.candidates || [];
      if (!cands.length) {
        allHaveMatch = false;
        return `
          <div class="card">
            <div class="fw-700 mb-8">⚠️ ${esc(t("leg_n", { n: segIdx + 1 }))} → ${esc(t("leg_n", { n: segIdx + 2 }))}</div>
            <div class="muted">${esc(t("no_overlap_found"))}</div>
          </div>
        `;
      }

      const selIdx = tr.selectedPairs[segIdx] ?? 0;
      const chosen = cands[selIdx] || cands[0];
      const walkMin = tr.walkOverrides[segIdx] ?? chosen.estimated_walk_min;
      const rideMin = tr.legs[segIdx]?.ride_min ?? chosen.estimated_ride_min;
      const showRideStepper = !(segIdx === 0 && tr.mode === "on_board");

      return `
        <div class="card">
          <div class="row-between mb-8">
            <div class="fw-700">
              🎯 ${esc(t("leg_n", { n: segIdx + 1 }))} → ${esc(t("leg_n", { n: segIdx + 2 }))} · ${esc(t("auto_transfer_points"))}
            </div>
            <span class="muted small">≤ ${seg.search_radius_m}m</span>
          </div>

          <div class="candidate-list">
            ${cands
              .slice(0, 6)
              .map((c, ci) => {
                const aName = pickLang(c.alight_stop.name_tc, c.alight_stop.name_en);
                const bName = pickLang(c.board_stop.name_tc, c.board_stop.name_en);
                return `
                  <div class="candidate-card ${ci === selIdx ? "selected" : ""}" data-seg="${segIdx}" data-cand="${ci}">
                    <div style="min-width:0">
                      <div class="fw-700 small">
                        ${c.exact_overlap ? `<span class="op-badge op-GMB" style="margin-right:4px">${esc(t("exact_overlap"))}</span>` : ""}
                        ${esc(aName)} ${aName !== bName ? `→ ${esc(bName)}` : ""}
                      </div>
                      <div class="muted mono">
                        ${esc(t("walk_dist"))} ${c.walk_distance_m}m (~${c.estimated_walk_min}${esc(t("min_short"))})
                      </div>
                    </div>
                    <span>${ci === selIdx ? "✅" : "○"}</span>
                  </div>
                `;
              })
              .join("")}
          </div>

          <div class="row-between mt-8" style="flex-wrap:wrap;gap:8px;padding-top:8px;border-top:1px solid var(--border)">
            ${
              showRideStepper
                ? `
                <div class="row">
                  <span class="small muted">${esc(t("est_ride"))}</span>
                  <div class="stepper">
                    <button type="button" data-ride-delta="-1" data-seg="${segIdx}">−</button>
                    <span>${rideMin}${esc(t("min_short"))}</span>
                    <button type="button" data-ride-delta="1" data-seg="${segIdx}">+</button>
                  </div>
                </div>
              `
                : `<span class="small muted">🚌 已在車上：直接使用落車站實時 ETA</span>`
            }
            <div class="row">
              <span class="small muted">${esc(t("est_walk"))}</span>
              <div class="stepper">
                <button type="button" data-walk-delta="-1" data-seg="${segIdx}">−</button>
                <span>${walkMin}${esc(t("min_short"))}</span>
                <button type="button" data-walk-delta="1" data-seg="${segIdx}">+</button>
              </div>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  wrap.querySelectorAll("[data-cand]").forEach((el) => {
    el.onclick = () => {
      const sIdx = Number(el.dataset.seg);
      const cIdx = Number(el.dataset.cand);
      tr.selectedPairs[sIdx] = cIdx;
      const chosen = tr.candidates.segments[sIdx].candidates[cIdx];
      tr.walkOverrides[sIdx] = chosen.estimated_walk_min;
      tr.legs[sIdx].ride_min = chosen.estimated_ride_min;
      tr.legs[sIdx]._rideTouched = false;
      persistTransferDraft();
      renderCandidatesSection(container);
      runEvaluation(container, false);
    };
  });

  wrap.querySelectorAll("[data-walk-delta]").forEach((btn) => {
    btn.onclick = () => {
      const sIdx = Number(btn.dataset.seg);
      const d = Number(btn.dataset.walkDelta);
      const cur = tr.walkOverrides[sIdx] ?? 2;
      tr.walkOverrides[sIdx] = Math.max(0, Math.min(30, cur + d));
      persistTransferDraft();
      renderCandidatesSection(container);
      runEvaluation(container, false);
    };
  });

  wrap.querySelectorAll("[data-ride-delta]").forEach((btn) => {
    btn.onclick = () => {
      const sIdx = Number(btn.dataset.seg);
      const d = Number(btn.dataset.rideDelta);
      const cur = tr.legs[sIdx].ride_min ?? 10;
      tr.legs[sIdx].ride_min = Math.max(1, Math.min(120, cur + d));
      tr.legs[sIdx]._rideTouched = true;
      persistTransferDraft();
      renderCandidatesSection(container);
      runEvaluation(container, false);
    };
  });

  if (!allHaveMatch) {
    const resWrap = container.querySelector("#transfer-result-wrap");
    if (resWrap) resWrap.innerHTML = "";
  }
}

function buildEvaluationPayload() {
  const tr = state.transfer;
  const segs = tr.candidates?.segments || [];
  if (!segs.length || segs.some((s) => !(s.candidates || []).length)) return null;

  const legsPayload = tr.legs.map((l, idx) => {
    let boardStopId = l.board_stop_id;
    let alightStopId = "";
    let boardStopNameTc = "";
    let boardStopNameEn = "";
    let alightStopNameTc = "";
    let alightStopNameEn = "";

    if (idx === 0) {
      const bs = (l.stops || []).find((s) => s.stop_id === boardStopId) || l.stops?.[0];
      if (bs) {
        boardStopId = bs.stop_id;
        boardStopNameTc = bs.name_tc;
        boardStopNameEn = bs.name_en;
      }
    } else {
      const prevSeg = segs[idx - 1];
      const chosen = prevSeg.candidates[tr.selectedPairs[idx - 1] ?? 0];
      boardStopId = chosen.board_stop.stop_id;
      boardStopNameTc = chosen.board_stop.name_tc;
      boardStopNameEn = chosen.board_stop.name_en;
    }

    if (idx < segs.length) {
      const nextSeg = segs[idx];
      const chosen = nextSeg.candidates[tr.selectedPairs[idx] ?? 0];
      alightStopId = chosen.alight_stop.stop_id;
      alightStopNameTc = chosen.alight_stop.name_tc;
      alightStopNameEn = chosen.alight_stop.name_en;
    }

    return {
      operator: l.operator,
      route_key: l.route_key,
      route_code: l.route?.route_code || l.route_key.split(":")[0],
      dest_tc: l.route?.dest_tc || "",
      dest_en: l.route?.dest_en || "",
      color: l.route?.extra?.color || null,
      board_stop_id: boardStopId,
      board_stop_name_tc: boardStopNameTc,
      board_stop_name_en: boardStopNameEn,
      alight_stop_id: alightStopId,
      alight_stop_name_tc: alightStopNameTc,
      alight_stop_name_en: alightStopNameEn,
      ride_min: l.ride_min || 10,
    };
  });

  const transfersPayload = segs.map((seg, segIdx) => {
    const chosen = seg.candidates[tr.selectedPairs[segIdx] ?? 0];
    return {
      walk_min: tr.walkOverrides[segIdx] ?? chosen.estimated_walk_min,
      walk_distance_m: chosen.walk_distance_m,
    };
  });

  return { legs: legsPayload, transfers: transfersPayload, mode: tr.mode };
}

async function runEvaluation(container, forceRefresh) {
  const payload = buildEvaluationPayload();
  const resWrap = container.querySelector("#transfer-result-wrap");
  if (!payload || !resWrap) return;

  resWrap.innerHTML = `<div class="card empty-state">${esc(t("loading"))}</div>`;
  try {
    const ev = await api.transferEvaluate(payload.legs, payload.transfers, payload.mode, forceRefresh);
    state.transfer.evaluation = ev;
    state.transfer.lastEvalPayload = payload;
    state.transfer.selectedOptionIdx = 0;
    renderEvaluationSection(container);
  } catch (err) {
    resWrap.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
  }
}

function renderEvaluationSection(container) {
  const tr = state.transfer;
  const ev = tr.evaluation;
  const payload = tr.lastEvalPayload;
  const resWrap = container.querySelector("#transfer-result-wrap");
  if (!resWrap || !ev || !payload) return;

  const journeys = ev.journeys || [];
  if (!journeys.length) {
    resWrap.innerHTML = `
      <div class="card empty-state">
        <div class="big-ico">⏱️</div>
        <div>第 1 程目前未有實時班次資料（可能非服務時間）</div>
      </div>
    `;
    return;
  }

  const optIdx = Math.min(tr.selectedOptionIdx || 0, journeys.length - 1);
  const j = journeys[optIdx];

  const optionPills = journeys
    .map((item, i) => {
      const waitTag =
        item.total_transfer_wait_min !== null ? ` · 等 ${item.total_transfer_wait_min}${t("min_short")}` : "";
      return `
        <button type="button" class="chip ${i === optIdx ? "active" : ""}" data-opt-idx="${i}">
          ${esc(t("option_n", { n: i + 1 }))}${esc(waitTag)}
        </button>
      `;
    })
    .join("");

  let timelineHtml = "";
  for (let i = 0; i < j.legs.length; i++) {
    const jl = j.legs[i];
    const lp = payload.legs[i];
    const dest = pickLang(lp.dest_tc, lp.dest_en);
    const boardName = pickLang(lp.board_stop_name_tc, lp.board_stop_name_en);
    const alightName = pickLang(lp.alight_stop_name_tc, lp.alight_stop_name_en);

    const timeLineText =
      i === 0 && tr.mode === "on_board"
        ? `預計 ${jl.alight_in_min} ${t("min")} 後到達落車站 (${formatClock(jl.alight_eta_iso)})`
        : jl.board_eta_iso
        ? `${jl.board_in_min <= 0 ? t("arriving") : `${jl.board_in_min} ${t("min")} 後開出`} (${formatClock(jl.board_eta_iso)})${
            jl.platform ? ` · ${t("platform")} ${jl.platform}` : ""
          }`
        : t("no_eta");

    timelineHtml += `
      <div class="tl-item">
        <span class="tl-dot" style="background:${lp.color || "var(--accent)"}"></span>
        <div class="row mb-8" style="margin-bottom:4px">
          ${renderOpBadge(lp.operator)}
          ${renderRouteBadge(lp.operator, lp.route_code, lp.color)}
          <div>
            <div class="fw-700">${esc(t("to_dest"))} ${esc(dest)}</div>
            <div class="small mono" style="color:var(--accent);font-weight:700">${esc(timeLineText)}</div>
          </div>
        </div>
        ${
          i === 0 && tr.mode === "on_board"
            ? `<div class="muted small">落車站：${esc(alightName)}</div>`
            : `<div class="muted small">上車站：${esc(boardName)}${
                alightName ? ` → 落車站：${esc(alightName)} (約 ${lp.ride_min}${t("min_short")} · ${formatClock(jl.alight_eta_iso)})` : ""
              }</div>`
        }
      </div>
    `;

    if (i < j.transfers.length) {
      const segTr = j.transfers[i];
      const stLabel = t(`status_${segTr.status}`);
      const waitHeadline =
        segTr.wait_min !== null
          ? `${t("wait_transfer")} ${segTr.wait_min} ${t("min")}`
          : stLabel;

      timelineHtml += `
        <div class="tl-wait-box ${esc(segTr.status)}">
          <div class="row-between">
            <span class="wait-big">${esc(waitHeadline)}</span>
            <span class="fw-700 small">${esc(stLabel)}</span>
          </div>
          <div class="small mono" style="margin-top:4px">
            🚶 ${esc(t("walk_dist"))} ${segTr.walk_min}${esc(t("min_short"))} (${segTr.walk_distance_m ?? "-"}m) · 抵達下站 ${formatClock(
        segTr.ready_iso
      )}${segTr.caught_eta_iso ? ` → 接駁班次 ${formatClock(segTr.caught_eta_iso)}` : ""}
          </div>
          ${
            segTr.missed_by_min
              ? `<div class="small" style="margin-top:2px;opacity:0.9">⚡ ${esc(t("missed_hint", { m: segTr.missed_by_min }))}</div>`
              : ""
          }
          ${
            segTr.backup_wait_min !== null && segTr.backup_wait_min !== undefined
              ? `<div class="small" style="margin-top:2px;opacity:0.85">🔄 ${esc(t("backup_hint", { m: segTr.backup_wait_min }))}</div>`
              : ""
          }
        </div>
      `;
    }
  }

  const defaultTitle = payload.legs.map((l) => l.route_code).join(" → ");

  resWrap.innerHTML = `
    <div class="card">
      <div class="row-between mb-8" style="flex-wrap:wrap;gap:6px">
        <div class="fw-700">
          ⏱️ ${esc(t("total_wait"))}：
          <span class="mono" style="color:var(--accent)">
            ${j.total_transfer_wait_min !== null ? `${j.total_transfer_wait_min} ${t("min")}` : t("no_eta")}
          </span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="btn-save-transfer">⭐ ${esc(t("save_transfer"))}</button>
      </div>

      <div class="chip-row">${optionPills}</div>
      <div class="timeline">${timelineHtml}</div>
    </div>
  `;

  resWrap.querySelectorAll("[data-opt-idx]").forEach((btn) => {
    btn.onclick = () => {
      state.transfer.selectedOptionIdx = Number(btn.dataset.optIdx);
      renderEvaluationSection(container);
    };
  });

  resWrap.querySelector("#btn-save-transfer").onclick = () => {
    openBookmarkPicker({
      kind: "transfer",
      title: defaultTitle,
      payload,
    });
  };
}
