import { api } from "../api.js";
import { opLabel, pickLang, t } from "../i18n.js";
import { icon } from "../icons.js";
import { persistTransferDraft, state } from "../state.js";
import {
  bindStopLinks,
  esc,
  formatClock,
  openBookmarkPicker,
  openStopMapModal,
  renderOpBadge,
  renderRouteBadge,
  renderStopLink,
  showToast,
} from "../ui.js";

const ALL_OPS = ["KMB", "CTB", "MTR", "GMB", "LRT", "MTR_BUS"];
const RIDE_MEM_KEY = "hktg_ride_overrides_v1";
const MODE_DWELL_MIN = { MTR: 0.5, LRT: 0.4, KMB: 0.3, CTB: 0.3, MTR_BUS: 0.3, GMB: 0.2 };
let searchTimers = {};

function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dp = toRad(lat2 - lat1);
  const dl = toRad(lng2 - lng1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function computeSegmentRideStats(stopsSegment, operator) {
  const pts = (stopsSegment || []).filter((s) => s.lat != null && s.lng != null);
  const rawHops = Math.max(0, (stopsSegment || []).length - 1);
  if (pts.length < 2) {
    return { minutes: Math.max(1, (stopsSegment || []).length), hops: rawHops, distanceKm: null };
  }
  const op = (operator || "KMB").toUpperCase();
  const dwell = MODE_DWELL_MIN[op] || 0.3;
  let totalMin = 0;
  let totalM = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = haversineM(pts[i].lat, pts[i].lng, pts[i + 1].lat, pts[i + 1].lng);
    totalM += d;
    if (op === "MTR") {
      const effKm = (d * 1.08) / 1000;
      const speed = d >= 4500 ? 92 : d >= 2500 ? 70 : d >= 1200 ? 54 : 42;
      totalMin += (effKm / speed) * 60 + 0.7;
    } else if (op === "LRT") {
      totalMin += ((d * 1.12) / 1000 / 20) * 60 + dwell;
    } else {
      let speed = 18;
      let winding = 1.24;
      if (d >= 2000) {
        speed = 52;
        winding = 1.14;
      } else if (d >= 800) {
        speed = 32;
        winding = 1.18;
      }
      totalMin += ((d * winding) / 1000 / speed) * 60 + dwell;
    }
  }
  const endDwell = op === "MTR" ? 0.35 : dwell;
  return {
    minutes: Math.max(1, Math.round(Math.max(1, totalMin - endDwell))),
    hops: pts.length - 1,
    distanceKm: Number((totalM / 1000).toFixed(1)),
  };
}

function estimateSegmentedRideMin(stopsSegment, operator) {
  return computeSegmentRideStats(stopsSegment, operator).minutes;
}

function formatStopsDist(stats) {
  if (!stats || !stats.hops || stats.distanceKm == null) return "";
  return t("stops_dist_summary", { n: stats.hops, km: stats.distanceKm.toFixed(1) });
}

function getLegStopsSlice(leg, boardStopId, alightStopId) {
  const stops = leg?.stops || [];
  if (!stops.length || !alightStopId) return [];
  const bObj = boardStopId ? stops.find((s) => s.stop_id === boardStopId) || stops[0] : stops[0];
  const aObj = findAlightStopObj(stops, alightStopId, bObj?.seq ?? 0);
  if (!bObj || !aObj || aObj.seq <= bObj.seq) return [];
  return stops.filter((s) => s.seq >= bObj.seq && s.seq <= aObj.seq);
}

function findAlightStopObj(stops, alightStopId, minSeq = 0) {
  if (!stops?.length || !alightStopId) return null;
  // Prefer a match strictly after minSeq (critical for circular routes where seq=1 & seq=last share the same stop_id)
  return stops.find((s) => s.stop_id === alightStopId && s.seq > minSeq) || stops.find((s) => s.stop_id === alightStopId) || null;
}

function getLeg0AlightStop() {
  const tr = state.transfer;
  const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
  const leg0 = readyLegs[0];
  if (!leg0) return null;
  const stops = leg0.stops || [];
  if (readyLegs.length === 1) {
    const bObj = stops.find((s) => s.stop_id === leg0.board_stop_id) || stops[0];
    const minSeq = tr.mode === "on_board" ? 0 : bObj?.seq ?? 0;
    return findAlightStopObj(stops, leg0.alight_stop_id, minSeq) || stops[stops.length - 1] || null;
  }
  const seg0 = tr.candidates?.segments?.[0];
  const chosen = seg0?.candidates?.[tr.selectedPairs[0] ?? 0];
  if (chosen?.alight_stop) {
    return stops.find((s) => s.stop_id === chosen.alight_stop.stop_id && s.seq === chosen.alight_stop.seq) || chosen.alight_stop;
  }
  return stops[stops.length - 1] || null;
}

function computeOnBoardRemainingMin() {
  const tr = state.transfer;
  if (tr.mode !== "on_board") return null;
  const leg0 = tr.legs[0];
  if (!leg0?.current_stop_id || !(leg0.stops || []).length) return null;
  const alightStop = getLeg0AlightStop();
  const curStop = leg0.stops.find((s) => s.stop_id === leg0.current_stop_id);
  if (!curStop || !alightStop || curStop.seq >= alightStop.seq) return null;
  const segStops = leg0.stops.filter((s) => s.seq >= curStop.seq && s.seq <= alightStop.seq);
  return estimateSegmentedRideMin(segStops, leg0.operator);
}

function matchOnBoardStopByGps(container, { silent = false } = {}) {
  const tr = state.transfer;
  const leg0 = tr.legs[0];
  if (!leg0 || !(leg0.stops || []).length) return;
  if (!navigator.geolocation) {
    if (!silent) showToast(t("gps_failed"));
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const alightStop = getLeg0AlightStop();
      const maxSeq = alightStop?.seq ?? Infinity;
      let best = null;
      let bestDist = Infinity;
      for (const s of leg0.stops || []) {
        if (s.seq >= maxSeq || s.lat == null || s.lng == null) continue;
        const d = haversineM(lat, lng, s.lat, s.lng);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
      if (!best || bestDist > 1500) {
        if (!silent) showToast(t("gps_no_nearby_stop"));
        return;
      }
      leg0.current_stop_id = best.stop_id;
      persistTransferDraft();
      const rem = computeOnBoardRemainingMin();
      if (!silent) {
        showToast(t("gps_matched_hint", { stop: pickLang(best.name_tc, best.name_en), m: rem || 1 }));
      }
      const legsWrap = container.querySelector("#transfer-legs-wrap");
      if (legsWrap) {
        legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
        bindTransferBuilder(container);
      }
      runEvaluation(container, false);
    },
    () => {
      if (!silent) showToast(t("gps_failed"));
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 15000 }
  );
}

function getLastLegBoardStop() {
  const tr = state.transfer;
  const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
  if (readyLegs.length === 1) {
    const l0 = readyLegs[0];
    return (l0.stops || []).find((s) => s.stop_id === l0.board_stop_id) || l0.stops?.[0] || null;
  }
  const segs = tr.candidates?.segments || [];
  if (segs.length) {
    const lastSegIdx = segs.length - 1;
    const chosen = segs[lastSegIdx]?.candidates?.[tr.selectedPairs[lastSegIdx] ?? 0];
    if (chosen?.board_stop) return chosen.board_stop;
  }
  const lastLeg = tr.legs[tr.legs.length - 1];
  return lastLeg?.stops?.[0] || null;
}

function applyRideTimeForFinalLeg() {
  const tr = state.transfer;
  const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
  const isSingle = readyLegs.length === 1;
  const lastLeg = isSingle ? readyLegs[0] : tr.legs[tr.legs.length - 1];
  if (!lastLeg) return;
  const stops = lastLeg.stops || [];
  if (!stops.length) return;

  const boardStop = getLastLegBoardStop();
  const boardObj = boardStop ? stops.find((s) => s.stop_id === boardStop.stop_id) || boardStop : stops[0];

  if (isSingle && !lastLeg.alight_stop_id) {
    const terminus = stops[stops.length - 1];
    if (terminus && (tr.mode === "on_board" || !boardObj || terminus.seq > boardObj.seq)) {
      lastLeg.alight_stop_id = terminus.stop_id;
    }
  }

  if (!lastLeg.alight_stop_id) {
    lastLeg.ride_min = 0;
    lastLeg._rideFromMemory = false;
    return;
  }

  const minSeq = isSingle && tr.mode === "on_board" ? 0 : boardObj?.seq ?? 0;
  const alightObj = findAlightStopObj(stops, lastLeg.alight_stop_id, minSeq);
  const invalidOrder = !alightObj || (!(isSingle && tr.mode === "on_board") && boardObj?.seq != null && alightObj.seq <= boardObj.seq);
  if (invalidOrder) {
    if (isSingle) {
      const fallback = stops[stops.length - 1];
      lastLeg.alight_stop_id = fallback ? fallback.stop_id : "";
    } else {
      lastLeg.alight_stop_id = "";
      lastLeg.ride_min = 0;
      lastLeg._rideFromMemory = false;
      return;
    }
  }

  const finalAlight = findAlightStopObj(stops, lastLeg.alight_stop_id, minSeq);
  if (!finalAlight) {
    lastLeg.ride_min = 0;
    lastLeg._rideFromMemory = false;
    return;
  }

  const startSeq = boardObj?.seq ?? stops[0].seq;
  const segStops = stops.filter((s) => s.seq >= startSeq && s.seq <= finalAlight.seq);
  const stats = computeSegmentRideStats(segStops, lastLeg.operator);
  lastLeg._rideStats = stats;

  const saved = getSavedRideMin(lastLeg.operator, lastLeg.route_key, boardObj?.stop_id || "", finalAlight.stop_id);
  if (saved !== null) {
    lastLeg.ride_min = saved;
    lastLeg._rideFromMemory = true;
  } else if (!lastLeg._rideTouched || !lastLeg.ride_min) {
    lastLeg.ride_min = stats.minutes;
    lastLeg._rideFromMemory = false;
  }
}

async function hydrateSingleLegAndEvaluate(container, forceRefresh, { silent = false } = {}) {
  const tr = state.transfer;
  const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
  if (readyLegs.length !== 1) return;
  const leg = readyLegs[0];
  let hydratedNow = false;
  if (!(leg.stops || []).length) {
    try {
      const detail = await api.routeStops(leg.operator, leg.route_key);
      leg.route_key = detail.route_key;
      leg.route = detail.route;
      leg.stops = detail.stops || [];
      if (!leg.board_stop_id && leg.stops.length) {
        leg.board_stop_id = leg.stops[0].stop_id;
      }
      if (!leg.alight_stop_id && leg._savedAlightStopId) {
        leg.alight_stop_id = leg._savedAlightStopId;
      }
      hydratedNow = true;
    } catch (err) {
      const resWrap = container.querySelector("#transfer-result-wrap");
      if (resWrap && !silent) resWrap.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
      return;
    }
  }
  applyRideTimeForFinalLeg();
  if (hydratedNow && !silent) {
    renderTransfers(container, { forceRefresh: false });
    return;
  }
  if (tr.setupCollapsed) {
    const compactBar = container.querySelector("#transfer-compact-bar");
    if (compactBar) {
      compactBar.outerHTML = renderCompactSetupBar();
      bindTransferBuilder(container);
    }
  }
  await runEvaluation(container, forceRefresh, { silent, preserveOption: silent });
}

export async function refreshTransfersInPlace(container) {
  const tr = state.transfer;
  const readyCount = tr.legs.filter((l) => l.operator && l.route_key).length;
  if (readyCount < 1) return;
  if (!container.querySelector("#transfer-result-wrap")) {
    await renderTransfers(container, { forceRefresh: true });
    return;
  }
  if (readyCount === 1) {
    await hydrateSingleLegAndEvaluate(container, true, { silent: true });
    return;
  }
  if (!tr.candidates) {
    await fetchAndRenderCandidates(container, true, { silent: true });
    return;
  }
  await runEvaluation(container, true, { silent: true, preserveOption: true });
}

function loadRideMemory() {
  try {
    return JSON.parse(localStorage.getItem(RIDE_MEM_KEY) || "{}");
  } catch {
    return {};
  }
}

function getSavedRideMin(op, routeKey, boardStopId, alightStopId) {
  if (!op || !routeKey || !alightStopId) return null;
  const mem = loadRideMemory();
  const key = `${op}:${routeKey}:${boardStopId || "*"}->${alightStopId}`;
  return typeof mem[key] === "number" ? mem[key] : null;
}

function saveRideMin(op, routeKey, boardStopId, alightStopId, minutes) {
  if (!op || !routeKey || !alightStopId) return;
  try {
    const mem = loadRideMemory();
    const key = `${op}:${routeKey}:${boardStopId || "*"}->${alightStopId}`;
    mem[key] = minutes;
    localStorage.setItem(RIDE_MEM_KEY, JSON.stringify(mem));
  } catch {
    // ignore storage errors
  }
}

function clearSavedRideMin(op, routeKey, boardStopId, alightStopId) {
  if (!op || !routeKey || !alightStopId) return;
  try {
    const mem = loadRideMemory();
    const key = `${op}:${routeKey}:${boardStopId || "*"}->${alightStopId}`;
    if (key in mem) {
      delete mem[key];
      localStorage.setItem(RIDE_MEM_KEY, JSON.stringify(mem));
    }
  } catch {
    // ignore storage errors
  }
}

function renderCompactSetupBar() {
  const tr = state.transfer;
  const validLegs = tr.legs.filter((l) => l.operator && l.route_key && l.route);
  const badges = validLegs
    .map((l) => renderRouteBadge(l.operator, l.route.route_code, l.route.extra?.color || null))
    .join(`<span class="muted">→</span>`);

  const segs = tr.candidates?.segments || [];
  const stopParts = [];
  if (validLegs.length === 1) {
    const l0 = validLegs[0];
    const bStop = (l0.stops || []).find((s) => s.stop_id === l0.board_stop_id);
    const aStop = (l0.stops || []).find((s) => s.stop_id === l0.alight_stop_id);
    if (tr.mode === "before_boarding" && bStop) stopParts.push(pickLang(bStop.name_tc, bStop.name_en));
    if (aStop) stopParts.push(`${stopParts.length ? "→ " : ""}${pickLang(aStop.name_tc, aStop.name_en)}`);
  } else {
    if (segs.length) {
      const firstCand = segs[0]?.candidates?.[tr.selectedPairs[0] ?? 0];
      if (firstCand) {
        stopParts.push(pickLang(firstCand.alight_stop.name_tc, firstCand.alight_stop.name_en));
      }
    }
    const lastLeg = tr.legs[tr.legs.length - 1];
    if (lastLeg?.alight_stop_id && lastLeg.stops?.length) {
      const finalStop = lastLeg.stops.find((s) => s.stop_id === lastLeg.alight_stop_id);
      if (finalStop) {
        stopParts.push(`→ ${pickLang(finalStop.name_tc, finalStop.name_en)}`);
      }
    }
  }

  return `
    <div class="transfer-compact-bar" id="transfer-compact-bar">
      <div class="transfer-compact-info">
        <div class="row" style="flex-wrap:wrap;gap:6px">${badges}</div>
        ${stopParts.length ? `<div class="transfer-compact-sub">${esc(stopParts.join(" "))}</div>` : ""}
      </div>
      <div class="row" style="flex-shrink:0">
        <button type="button" class="btn-icon" id="btn-swap-return-compact" title="${esc(t("swap_return"))}">${icon("swap", 15)}</button>
        <button type="button" class="btn btn-sm" id="btn-expand-setup">${icon("chevronDown", 14)} ${esc(t("expand_setup"))}</button>
      </div>
    </div>
  `;
}

export async function renderTransfers(container, { forceRefresh = false } = {}) {
  const tr = state.transfer;
  if (!Array.isArray(tr.legs) || !tr.legs.length) {
    tr.legs = [{ operator: "", route_key: "", route: null, stops: [], board_stop_id: "", alight_stop_id: "", ride_min: 15 }];
  }
  const readyCount = tr.legs.filter((l) => l.operator && l.route_key).length;
  const canCollapse = readyCount >= 1;
  if (!canCollapse) tr.setupCollapsed = false;
  const collapsed = canCollapse && Boolean(tr.setupCollapsed);

  container.innerHTML = `
    ${collapsed ? renderCompactSetupBar() : ""}
    <div id="transfer-setup-wrap" style="${collapsed ? "display:none" : ""}">
      <div class="card">
        <div class="row-between mb-8" style="flex-wrap:wrap;gap:6px">
          <div class="fw-700 row">${icon("transfer", 15)} <span>${esc(t("transfer_title"))}</span></div>
          <div class="row" style="flex-wrap:wrap">
            ${
              readyCount >= 1
                ? `<button type="button" class="btn btn-sm" id="btn-swap-return">${icon("swap", 14)} ${esc(t("swap_return"))}</button>`
                : ""
            }
            ${
              canCollapse && (readyCount === 1 || tr.candidates)
                ? `<button type="button" class="btn btn-sm" id="btn-collapse-setup">${icon("chevronUp", 14)} ${esc(t("collapse_setup"))}</button>`
                : ""
            }
          </div>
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
          <button type="button" class="btn btn-sm" id="btn-add-leg">${icon("plus", 14)} ${esc(t("add_leg").replace(/^\+\s*/, ""))}</button>
          ${
            readyCount >= 2
              ? `<button type="button" class="btn btn-primary btn-sm" id="btn-find-overlap">${icon("search", 14)} ${esc(t("auto_transfer_points"))}</button>`
              : readyCount === 1
              ? `<button type="button" class="btn btn-primary btn-sm" id="btn-calc-direct">${icon("clock", 14)} ${esc(t("calc_direct_btn"))}</button>`
              : ""
          }
        </div>
      </div>

      <div id="transfer-candidates-wrap"></div>
    </div>
    <div id="transfer-result-wrap"></div>
  `;

  bindTransferBuilder(container);

  if (readyCount === 1) {
    tr.candidates = null;
    await hydrateSingleLegAndEvaluate(container, forceRefresh);
  } else if (readyCount >= 2) {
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
  const tr = state.transfer;
  const hasRoute = Boolean(leg.operator && leg.route_key && leg.route);
  const dest = hasRoute ? pickLang(leg.route.dest_tc, leg.route.dest_en) : "";
  const orig = hasRoute ? pickLang(leg.route.orig_tc, leg.route.orig_en) : "";
  const color = leg.route?.extra?.color || null;
  const stops = leg.stops || [];
  const needOriginStop = idx === 0 && tr.mode === "before_boarding" && stops.length > 0;
  const needOnBoardCurrentStop = idx === 0 && tr.mode === "on_board" && stops.length > 1;
  const isLastLeg = idx === totalLegs - 1;
  const isSingle = totalLegs === 1;
  const opFilter = leg._opFilter || "";

  let onBoardCurrentHtml = "";
  if (hasRoute && needOnBoardCurrentStop) {
    const alightStop = getLeg0AlightStop();
    const maxSeq = alightStop?.seq ?? stops[stops.length - 1].seq;
    const eligibleCur = stops.filter((s) => s.seq < maxSeq);
    if (eligibleCur.length) {
      const remMin = computeOnBoardRemainingMin();
      onBoardCurrentHtml = `
        <div style="margin-bottom:8px">
          <div class="row-between" style="margin-bottom:4px;gap:6px">
            <label class="muted small">${esc(t("current_stop_label"))}</label>
            <button type="button" class="btn btn-sm" id="btn-onboard-gps" style="min-height:26px;padding:3px 8px">${icon("gps", 13)} ${esc(t("gps_match_stop"))}</button>
          </div>
          <select class="select" data-current-stop="0">
            <option value="">${esc(t("current_stop_none"))}</option>
            ${eligibleCur
              .map(
                (s) =>
                  `<option value="${esc(s.stop_id)}" ${s.stop_id === leg.current_stop_id ? "selected" : ""}>${s.seq}. ${esc(
                    pickLang(s.name_tc, s.name_en)
                  )}</option>`
              )
              .join("")}
          </select>
          ${remMin != null ? `<div class="muted small mono" style="margin-top:4px">${esc(t("onboard_matched_sub", { m: remMin }))}</div>` : ""}
        </div>
      `;
    }
  }

  let alightSelectHtml = "";
  if (hasRoute && isLastLeg && stops.length > 1) {
    let minSeq = -1;
    if (isSingle) {
      if (tr.mode === "before_boarding") {
        const bObj = stops.find((s) => s.stop_id === leg.board_stop_id) || stops[0];
        minSeq = bObj?.seq ?? 0;
      } else {
        minSeq = -1; // on_board: allow picking any stop along the route as alighting stop
      }
    } else {
      const boardStop = getLastLegBoardStop();
      minSeq = boardStop?.seq ?? stops[0].seq;
    }
    const eligibleFinals = stops.filter((s) => s.seq > minSeq);
    if (eligibleFinals.length) {
      const selectedAlight = leg.alight_stop_id || "";
      const showRideStepper = Boolean(selectedAlight) && !(isSingle && tr.mode === "on_board");
      const rideVal = leg.ride_min || 10;
      const fromMem = Boolean(leg._rideFromMemory);
      const distLabel = formatStopsDist(leg._rideStats);
      alightSelectHtml = `
        <div style="margin-top:8px">
          <label class="muted small" style="display:block;margin-bottom:4px">${esc(
            isSingle ? t("select_alight_stop") : t("final_stop_label")
          )}</label>
          <select class="select" data-alight-stop="${idx}">
            ${isSingle ? "" : `<option value="">${esc(t("final_stop_none"))}</option>`}
            ${eligibleFinals
              .map(
                (s) =>
                  `<option value="${esc(s.stop_id)}" ${s.stop_id === selectedAlight ? "selected" : ""}>${s.seq}. ${esc(
                    pickLang(s.name_tc, s.name_en)
                  )}</option>`
              )
              .join("")}
          </select>
          ${
            showRideStepper
              ? `
              <div class="row-between mt-8" style="flex-wrap:wrap;gap:8px">
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  <span class="small muted">${esc(isSingle ? t("est_ride") : t("final_ride_time"))}${
                    fromMem ? ` · ${esc(t("ride_remembered"))}` : ""
                  }</span>
                  ${distLabel ? `<span class="ride-meta-chip mono">${esc(distLabel)}</span>` : ""}
                  ${
                    fromMem
                      ? `<button type="button" class="btn-reset-link" data-reset-final-ride>${esc(t("reset_ride_est"))}</button>`
                      : ""
                  }
                </div>
                <div class="stepper">
                  <button type="button" data-final-ride-delta="-1">−</button>
                  <span>${rideVal}${esc(t("min_short"))}</span>
                  <button type="button" data-final-ride-delta="1">+</button>
                </div>
              </div>
            `
              : ""
          }
        </div>
      `;
    }
  }

  return `
    <div class="leg-box" data-leg-idx="${idx}">
      <div class="leg-header">
        <span class="leg-tag">${esc(t("leg_n", { n: idx + 1 }))}</span>
        <div class="row">
          ${hasRoute ? `<button type="button" class="btn btn-sm" data-clear-leg="${idx}">換路線</button>` : ""}
          ${totalLegs > 1 ? `<button type="button" class="btn-icon" data-remove-leg="${idx}" title="Remove">${icon("close", 15)}</button>` : ""}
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
                <label class="muted small" style="display:block;margin-bottom:4px">${esc(t("select_board_stop"))}</label>
                <select class="select" data-board-stop="${idx}">
                  ${(stops.length > 1 ? stops.slice(0, -1) : stops)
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
            ${onBoardCurrentHtml}
            ${alightSelectHtml}
          `
          : `
            <div class="chip-row" style="margin-bottom:6px">
              <button type="button" class="chip ${opFilter === "" ? "active" : ""}" data-leg-op="${idx}|">${esc(t("all_ops"))}</button>
              ${ALL_OPS.map(
                (op) => `
                <button type="button" class="chip ${opFilter === op ? "active" : ""}" data-leg-op="${idx}|${op}">
                  ${esc(opLabel(op))}
                </button>`
              ).join("")}
            </div>
            <input class="input" data-leg-search="${idx}" value="${esc(leg._searchText || "")}" placeholder="${esc(t("search_route_ph"))}" />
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
      renderTransfers(container).then(() => {
        if (tr.mode === "on_board" && tr.legs[0]?.stops?.length && !tr.legs[0].current_stop_id) {
          matchOnBoardStopByGps(container, { silent: true });
        }
      });
    };
  });

  const onBoardGpsBtn = container.querySelector("#btn-onboard-gps");
  if (onBoardGpsBtn) {
    onBoardGpsBtn.onclick = () => matchOnBoardStopByGps(container, { silent: false });
  }

  container.querySelectorAll("[data-current-stop]").forEach((sel) => {
    sel.onchange = () => {
      if (!tr.legs[0]) return;
      tr.legs[0].current_stop_id = sel.value;
      persistTransferDraft();
      const legsWrap = container.querySelector("#transfer-legs-wrap");
      if (legsWrap) {
        legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
        bindTransferBuilder(container);
      }
      runEvaluation(container, false);
    };
  });

  const expandBtn = container.querySelector("#btn-expand-setup");
  if (expandBtn) {
    expandBtn.onclick = () => {
      tr.setupCollapsed = false;
      persistTransferDraft();
      renderTransfers(container, { forceRefresh: false });
    };
  }

  const collapseBtn = container.querySelector("#btn-collapse-setup");
  if (collapseBtn) {
    collapseBtn.onclick = () => {
      tr.setupCollapsed = true;
      persistTransferDraft();
      renderTransfers(container, { forceRefresh: false });
    };
  }

  const runSwapReturn = async (btnEl) => {
    btnEl.disabled = true;
    try {
      const reversed = [...tr.legs].reverse();
      const newLegs = [];
      for (const l of reversed) {
        if (!l.operator || !l.route_key || !l.route) {
          newLegs.push(l);
          continue;
        }
        const searchRes = await api.search(l.route.route_code, [l.operator]).catch(() => ({ routes: [] }));
        const opp = (searchRes.routes || []).find(
          (r) =>
            r.operator === l.operator &&
            r.route_code.toUpperCase() === l.route.route_code.toUpperCase() &&
            r.direction !== l.route.direction
        );
        const targetKey = opp ? opp.route_key : l.route_key;
        const detail = await api.routeStops(l.operator, targetKey);
        newLegs.push({
          operator: l.operator,
          route_key: detail.route_key,
          route: detail.route,
          stops: detail.stops || [],
          board_stop_id: detail.stops?.[0]?.stop_id || "",
          alight_stop_id: "",
          ride_min: 10,
          _rideTouched: false,
          _rideFromMemory: false,
        });
      }
      if (newLegs.length === 1 && newLegs[0].stops?.length > 1) {
        newLegs[0].alight_stop_id = newLegs[0].stops[newLegs[0].stops.length - 1].stop_id;
      }
      tr.legs = newLegs;
      tr.candidates = null;
      tr.selectedPairs = {};
      tr.walkOverrides = {};
      tr.evaluation = null;
      tr.setupCollapsed = false;
      if (newLegs.length === 1) applyRideTimeForFinalLeg();
      persistTransferDraft();
      showToast(t("swap_return"));
      renderTransfers(container, { forceRefresh: true });
    } catch (err) {
      showToast(err.message);
    } finally {
      btnEl.disabled = false;
    }
  };

  const swapBtn = container.querySelector("#btn-swap-return");
  if (swapBtn) swapBtn.onclick = () => runSwapReturn(swapBtn);
  const swapCompactBtn = container.querySelector("#btn-swap-return-compact");
  if (swapCompactBtn) swapCompactBtn.onclick = () => runSwapReturn(swapCompactBtn);

  container.querySelector("#btn-add-leg").onclick = () => {
    if (tr.legs.length >= 4) {
      showToast("最多支援 4 程接駁");
      return;
    }
    const prevLast = tr.legs[tr.legs.length - 1];
    if (prevLast) {
      prevLast.alight_stop_id = "";
      prevLast._rideTouched = false;
    }
    tr.legs.push({ operator: "", route_key: "", route: null, stops: [], board_stop_id: "", alight_stop_id: "", ride_min: 10 });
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
      if (tr.legs.length === 1) {
        tr.legs[0]._rideTouched = false;
        applyRideTimeForFinalLeg();
      }
      persistTransferDraft();
      renderTransfers(container);
    };
  });

  container.querySelectorAll("[data-clear-leg]").forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.clearLeg);
      tr.legs[idx] = { operator: "", route_key: "", route: null, stops: [], board_stop_id: "", alight_stop_id: "", ride_min: 10 };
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
      tr.legs[idx]._rideTouched = false;
      tr.candidates = null;
      tr.evaluation = null;
      const readyCount = tr.legs.filter((l) => l.operator && l.route_key).length;
      if (readyCount === 1) {
        applyRideTimeForFinalLeg();
        persistTransferDraft();
        renderTransfers(container, { forceRefresh: false });
        return;
      }
      persistTransferDraft();
      fetchAndRenderCandidates(container, false);
    };
  });

  container.querySelectorAll("[data-alight-stop]").forEach((sel) => {
    sel.onchange = () => {
      const idx = Number(sel.dataset.alightStop);
      const leg = tr.legs[idx];
      if (!leg) return;
      leg.alight_stop_id = sel.value;
      leg._rideTouched = false;
      applyRideTimeForFinalLeg();
      persistTransferDraft();
      const legsWrap = container.querySelector("#transfer-legs-wrap");
      if (legsWrap) {
        legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
        bindTransferBuilder(container);
      }
      runEvaluation(container, false, { preserveOption: true });
    };
  });

  container.querySelectorAll("[data-final-ride-delta]").forEach((btn) => {
    btn.onclick = () => {
      const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
      const lastLeg = readyLegs.length === 1 ? readyLegs[0] : tr.legs[tr.legs.length - 1];
      if (!lastLeg || !lastLeg.alight_stop_id) return;
      const d = Number(btn.dataset.finalRideDelta);
      const nextVal = Math.max(1, Math.min(180, (lastLeg.ride_min || 10) + d));
      lastLeg.ride_min = nextVal;
      lastLeg._rideTouched = true;
      lastLeg._rideFromMemory = true;
      const boardStop = getLastLegBoardStop();
      if (boardStop) {
        saveRideMin(lastLeg.operator, lastLeg.route_key, boardStop.stop_id, lastLeg.alight_stop_id, nextVal);
      }
      persistTransferDraft();
      const legsWrap = container.querySelector("#transfer-legs-wrap");
      if (legsWrap) {
        legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
        bindTransferBuilder(container);
      }
      runEvaluation(container, false, { preserveOption: true });
    };
  });

  container.querySelectorAll("[data-reset-final-ride]").forEach((btn) => {
    btn.onclick = () => {
      const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
      const lastLeg = readyLegs.length === 1 ? readyLegs[0] : tr.legs[tr.legs.length - 1];
      if (!lastLeg || !lastLeg.alight_stop_id) return;
      const boardStop = getLastLegBoardStop();
      if (boardStop) {
        clearSavedRideMin(lastLeg.operator, lastLeg.route_key, boardStop.stop_id, lastLeg.alight_stop_id);
      }
      lastLeg._rideTouched = false;
      lastLeg._rideFromMemory = false;
      applyRideTimeForFinalLeg();
      persistTransferDraft();
      const legsWrap = container.querySelector("#transfer-legs-wrap");
      if (legsWrap) {
        legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
        bindTransferBuilder(container);
      }
      runEvaluation(container, false, { preserveOption: true });
    };
  });

  const runLegSearch = async (idx, q) => {
    const box = container.querySelector(`#leg-search-results-${idx}`);
    if (!box) return;
    if (!q) {
      box.innerHTML = "";
      return;
    }
    const opFilter = tr.legs[idx]._opFilter ? [tr.legs[idx]._opFilter] : [];
    try {
      const res = await api.search(q, opFilter);
      const routes = (res.routes || []).slice(0, 16);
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
            const stopsList = detail.stops || [];
            const isSingle = tr.legs.length === 1;
            const defaultAlight = isSingle && stopsList.length > 1 ? stopsList[stopsList.length - 1].stop_id : "";
            tr.legs[idx] = {
              operator: r.operator,
              route_key: detail.route_key,
              route: detail.route,
              stops: stopsList,
              board_stop_id: stopsList[0]?.stop_id || "",
              alight_stop_id: defaultAlight,
              ride_min: 10,
              _rideTouched: false,
            };
            tr.candidates = null;
            tr.evaluation = null;
            if (isSingle) applyRideTimeForFinalLeg();
            persistTransferDraft();
            renderTransfers(container);
          } catch (err) {
            showToast(err.message);
          }
        };
      });
    } catch {
      box.innerHTML = `<div class="muted mt-8">載入路線資料失敗，請稍後再試</div>`;
    }
  };

  container.querySelectorAll("[data-leg-op]").forEach((btn) => {
    btn.onclick = () => {
      const [idxStr, op] = btn.dataset.legOp.split("|");
      const idx = Number(idxStr);
      tr.legs[idx]._opFilter = op;
      const inp = container.querySelector(`[data-leg-search="${idx}"]`);
      if (inp) tr.legs[idx]._searchText = inp.value;
      renderTransfers(container);
      const q = (tr.legs[idx]._searchText || "").trim();
      if (q) runLegSearch(idx, q);
    };
  });

  container.querySelectorAll("[data-leg-search]").forEach((input) => {
    const idx = Number(input.dataset.legSearch);
    input.oninput = () => {
      tr.legs[idx]._searchText = input.value;
      clearTimeout(searchTimers[idx]);
      const q = input.value.trim();
      searchTimers[idx] = setTimeout(() => runLegSearch(idx, q), 200);
    };
  });

  const findBtn = container.querySelector("#btn-find-overlap");
  if (findBtn) {
    findBtn.onclick = () => {
      fetchAndRenderCandidates(container, true);
    };
  }

  const directBtn = container.querySelector("#btn-calc-direct");
  if (directBtn) {
    directBtn.onclick = () => {
      hydrateSingleLegAndEvaluate(container, true);
    };
  }
}

function applyRideTimeForSegment(segIdx, chosen) {
  const tr = state.transfer;
  const leg = tr.legs[segIdx];
  if (!leg || !chosen) return;
  const boardId =
    segIdx === 0
      ? leg.board_stop_id || leg.stops?.[0]?.stop_id || ""
      : tr.candidates?.segments?.[segIdx - 1]?.candidates?.[tr.selectedPairs[segIdx - 1] ?? 0]?.board_stop?.stop_id || "";
  const segSlice = getLegStopsSlice(leg, boardId, chosen.alight_stop.stop_id);
  const stats = segSlice.length >= 2 ? computeSegmentRideStats(segSlice, leg.operator) : null;
  leg._rideStats = stats;

  const saved = getSavedRideMin(leg.operator, leg.route_key, boardId, chosen.alight_stop.stop_id);
  if (saved !== null) {
    leg.ride_min = saved;
    leg._rideFromMemory = true;
  } else if (!leg._rideTouched) {
    leg.ride_min = stats ? stats.minutes : chosen.estimated_ride_min || 10;
    leg._rideFromMemory = false;
  }
}

async function fetchAndRenderCandidates(container, forceRefresh, { silent = false } = {}) {
  const tr = state.transfer;
  const validLegs = tr.legs.filter((l) => l.operator && l.route_key);
  if (validLegs.length < 2) {
    showToast("請先揀選最少 2 程路線");
    return;
  }

  const candWrap = container.querySelector("#transfer-candidates-wrap");
  if (candWrap && !silent) candWrap.innerHTML = `<div class="card empty-state">${esc(t("loading"))}</div>`;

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
        applyRideTimeForSegment(segIdx, chosen);
        if (tr.walkOverrides[segIdx] === undefined) {
          tr.walkOverrides[segIdx] = chosen.estimated_walk_min || 2;
        }
      }
    });

    // Apply optional final destination ride time on the last leg (restoring saved bookmark or draft)
    const lastLeg = tr.legs[tr.legs.length - 1];
    if (lastLeg) {
      if (!lastLeg.alight_stop_id && lastLeg._savedAlightStopId) {
        lastLeg.alight_stop_id = lastLeg._savedAlightStopId;
      }
      applyRideTimeForFinalLeg();
    }

    const anyMissing = (res.segments || []).some((s) => !(s.candidates || []).length);
    if (anyMissing && tr.setupCollapsed) {
      tr.setupCollapsed = false;
      renderTransfers(container, { forceRefresh: false });
      return;
    }

    const leg0Select = container.querySelector('[data-board-stop="0"]');
    if (!tr.setupCollapsed && !leg0Select && tr.mode === "before_boarding" && tr.legs[0]?.stops?.length) {
      renderTransfers(container, { forceRefresh: false });
      return;
    }

    // Refresh header collapse button, in-card stop dropdowns, or compact bar subtitle once candidates are hydrated
    if (tr.setupCollapsed) {
      const compactBar = container.querySelector("#transfer-compact-bar");
      if (compactBar) {
        compactBar.outerHTML = renderCompactSetupBar();
        bindTransferBuilder(container);
      }
    } else if (!container.querySelector("#btn-collapse-setup")) {
      renderTransfers(container, { forceRefresh: false });
      return;
    } else {
      const legsWrap = container.querySelector("#transfer-legs-wrap");
      if (legsWrap) {
        legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
        bindTransferBuilder(container);
      }
    }

    renderCandidatesSection(container);
    await runEvaluation(container, forceRefresh, { silent, preserveOption: silent });
  } catch (err) {
    if (candWrap && !silent) candWrap.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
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
            <div class="fw-700 row mb-8">${icon("alert", 15)} <span>${esc(t("leg_n", { n: segIdx + 1 }))} → ${esc(t("leg_n", { n: segIdx + 2 }))}</span></div>
            <div class="muted">${esc(t("no_overlap_found"))}</div>
          </div>
        `;
      }

      const selIdx = tr.selectedPairs[segIdx] ?? 0;
      const chosen = cands[selIdx] || cands[0];
      const walkMin = tr.walkOverrides[segIdx] ?? chosen.estimated_walk_min;
      const rideMin = tr.legs[segIdx]?.ride_min ?? chosen.estimated_ride_min;
      const fromMem = Boolean(tr.legs[segIdx]?._rideFromMemory);
      const distLabel = formatStopsDist(tr.legs[segIdx]?._rideStats);
      const showRideStepper = !(segIdx === 0 && tr.mode === "on_board");

      return `
        <div class="card">
          <div class="row-between mb-8">
            <div class="fw-700 small">
              ${esc(t("leg_n", { n: segIdx + 1 }))} → ${esc(t("leg_n", { n: segIdx + 2 }))} · ${esc(t("auto_transfer_points"))}
            </div>
            <span class="muted small mono">≤ ${seg.search_radius_m}m</span>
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
                        ${c.exact_overlap ? `<span class="op-badge op-GMB" style="margin-right:5px">${esc(t("exact_overlap"))}</span>` : ""}
                        ${esc(aName)} ${aName !== bName ? `→ ${esc(bName)}` : ""}
                      </div>
                      <div class="muted mono">
                        ${esc(t("walk_dist"))} ${c.walk_distance_m}m (~${c.estimated_walk_min}${esc(t("min_short"))})
                      </div>
                    </div>
                    <div class="row" style="gap:4px;flex-shrink:0">
                      <button type="button" class="btn-icon" data-cand-map="${segIdx}|${ci}" title="${esc(t("stop_map_title"))}">${icon("pin", 14)}</button>
                      <span style="color:${ci === selIdx ? "var(--accent)" : "var(--border-strong)"}">${ci === selIdx ? icon("check", 16) : ""}</span>
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>

          <div class="row-between mt-8" style="flex-wrap:wrap;gap:8px;padding-top:10px;border-top:1px solid var(--border)">
            ${
              showRideStepper
                ? `
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  <span class="small muted">${esc(t("est_ride"))}${fromMem ? ` · ${esc(t("ride_remembered"))}` : ""}</span>
                  ${distLabel ? `<span class="ride-meta-chip mono">${esc(distLabel)}</span>` : ""}
                  ${
                    fromMem
                      ? `<button type="button" class="btn-reset-link" data-reset-ride="${segIdx}">${esc(t("reset_ride_est"))}</button>`
                      : ""
                  }
                  <div class="stepper">
                    <button type="button" data-ride-delta="-1" data-seg="${segIdx}">−</button>
                    <span>${rideMin}${esc(t("min_short"))}</span>
                    <button type="button" data-ride-delta="1" data-seg="${segIdx}">+</button>
                  </div>
                </div>
              `
                : `<span class="small muted">已在車上：直接使用落車站實時 ETA</span>`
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

  wrap.querySelectorAll("[data-cand-map]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const [sIdxStr, cIdxStr] = btn.dataset.candMap.split("|");
      const seg = tr.candidates?.segments?.[Number(sIdxStr)];
      const cand = seg?.candidates?.[Number(cIdxStr)];
      if (!cand) return;
      const st = cand.alight_stop;
      const legRef = tr.legs[Number(sIdxStr)];
      openStopMapModal({
        operator: legRef?.operator || "",
        stop_id: st.stop_id,
        name_tc: st.name_tc,
        name_en: st.name_en,
        lat: st.lat,
        lng: st.lng,
        route_key: legRef?.route_key || "",
        route_code: legRef?.route?.route_code || "",
        color: legRef?.route?.extra?.color || null,
        seq: st.seq ?? null,
      });
    };
  });

  wrap.querySelectorAll("[data-cand]").forEach((el) => {
    el.onclick = () => {
      const sIdx = Number(el.dataset.seg);
      const cIdx = Number(el.dataset.cand);
      tr.selectedPairs[sIdx] = cIdx;
      const chosen = tr.candidates.segments[sIdx].candidates[cIdx];
      tr.walkOverrides[sIdx] = chosen.estimated_walk_min;
      tr.legs[sIdx]._rideTouched = false;
      applyRideTimeForSegment(sIdx, chosen);
      if (sIdx + 1 < segs.length) {
        const nextSeg = segs[sIdx + 1];
        const nextChosen = nextSeg?.candidates?.[tr.selectedPairs[sIdx + 1] ?? 0];
        if (nextChosen && tr.legs[sIdx + 1]) {
          tr.legs[sIdx + 1]._rideTouched = false;
          applyRideTimeForSegment(sIdx + 1, nextChosen);
        }
      }
      if (sIdx === segs.length - 1) {
        const lastLeg = tr.legs[tr.legs.length - 1];
        if (lastLeg) {
          lastLeg._rideTouched = false;
          applyRideTimeForFinalLeg();
        }
        const legsWrap = container.querySelector("#transfer-legs-wrap");
        if (legsWrap) {
          legsWrap.innerHTML = tr.legs.map((l, i) => renderLegBuilder(l, i, tr.legs.length)).join("");
          bindTransferBuilder(container);
        }
      }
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
      const leg = tr.legs[sIdx];
      const nextVal = Math.max(1, Math.min(180, (leg.ride_min ?? 10) + d));
      leg.ride_min = nextVal;
      leg._rideTouched = true;
      leg._rideFromMemory = true;
      const seg = tr.candidates?.segments?.[sIdx];
      const chosen = seg?.candidates?.[tr.selectedPairs[sIdx] ?? 0];
      if (chosen) {
        const boardId =
          sIdx === 0
            ? leg.board_stop_id || leg.stops?.[0]?.stop_id || ""
            : tr.candidates?.segments?.[sIdx - 1]?.candidates?.[tr.selectedPairs[sIdx - 1] ?? 0]?.board_stop?.stop_id || "";
        saveRideMin(leg.operator, leg.route_key, boardId, chosen.alight_stop.stop_id, nextVal);
      }
      persistTransferDraft();
      renderCandidatesSection(container);
      runEvaluation(container, false);
    };
  });

  wrap.querySelectorAll("[data-reset-ride]").forEach((btn) => {
    btn.onclick = () => {
      const sIdx = Number(btn.dataset.resetRide);
      const leg = tr.legs[sIdx];
      const seg = tr.candidates?.segments?.[sIdx];
      const chosen = seg?.candidates?.[tr.selectedPairs[sIdx] ?? 0];
      if (!leg || !chosen) return;
      const boardId =
        sIdx === 0
          ? leg.board_stop_id || leg.stops?.[0]?.stop_id || ""
          : tr.candidates?.segments?.[sIdx - 1]?.candidates?.[tr.selectedPairs[sIdx - 1] ?? 0]?.board_stop?.stop_id || "";
      clearSavedRideMin(leg.operator, leg.route_key, boardId, chosen.alight_stop.stop_id);
      leg._rideTouched = false;
      leg._rideFromMemory = false;
      applyRideTimeForSegment(sIdx, chosen);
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
  const readyLegs = tr.legs.filter((l) => l.operator && l.route_key);
  if (!readyLegs.length) return null;

  if (readyLegs.length === 1) {
    const l = readyLegs[0];
    const stops = l.stops || [];
    const boardPool = stops.length > 1 ? stops.slice(0, -1) : stops;
    const bs = boardPool.find((s) => s.stop_id === l.board_stop_id) || boardPool[0];
    const minSeq = tr.mode === "on_board" ? 0 : bs?.seq ?? 0;
    const as = findAlightStopObj(stops, l.alight_stop_id, minSeq) || stops[stops.length - 1];
    if (tr.mode === "before_boarding" && !bs) return null;
    if (tr.mode === "on_board" && !as) return null;
    return {
      legs: [
        {
          operator: l.operator,
          route_key: l.route_key,
          route_code: l.route?.route_code || l.route_key.split(":")[0],
          dest_tc: l.route?.dest_tc || "",
          dest_en: l.route?.dest_en || "",
          color: l.route?.extra?.color || null,
          board_stop_id: bs?.stop_id || "",
          board_stop_seq: bs?.seq ?? null,
          board_stop_name_tc: bs?.name_tc || "",
          board_stop_name_en: bs?.name_en || "",
          alight_stop_id: as?.stop_id || "",
          alight_stop_seq: as?.seq ?? null,
          alight_stop_name_tc: as?.name_tc || "",
          alight_stop_name_en: as?.name_en || "",
          ride_min: as ? l.ride_min || 10 : 0,
          manual_ride: Boolean(l._rideFromMemory),
          ride_hops: l._rideStats?.hops ?? null,
          ride_km: l._rideStats?.distanceKm ?? null,
          onboard_est_remaining_min: tr.mode === "on_board" ? computeOnBoardRemainingMin() : null,
        },
      ],
      transfers: [],
      mode: tr.mode,
    };
  }

  const segs = tr.candidates?.segments || [];
  if (!segs.length || segs.some((s) => !(s.candidates || []).length)) return null;

  const legsPayload = readyLegs.map((l, idx) => {
    let boardStopId = l.board_stop_id;
    let boardStopSeq = null;
    let alightStopId = "";
    let alightStopSeq = null;
    let boardStopNameTc = "";
    let boardStopNameEn = "";
    let alightStopNameTc = "";
    let alightStopNameEn = "";

    if (idx === 0) {
      const pool = (l.stops || []).length > 1 ? l.stops.slice(0, -1) : l.stops || [];
      const bs = pool.find((s) => s.stop_id === boardStopId) || pool[0];
      if (bs) {
        boardStopId = bs.stop_id;
        boardStopSeq = bs.seq ?? null;
        boardStopNameTc = bs.name_tc;
        boardStopNameEn = bs.name_en;
      }
    } else {
      const prevSeg = segs[idx - 1];
      const chosen = prevSeg.candidates[tr.selectedPairs[idx - 1] ?? 0];
      boardStopId = chosen.board_stop.stop_id;
      boardStopSeq = chosen.board_stop.seq ?? null;
      boardStopNameTc = chosen.board_stop.name_tc;
      boardStopNameEn = chosen.board_stop.name_en;
    }

    if (idx < segs.length) {
      const nextSeg = segs[idx];
      const chosen = nextSeg.candidates[tr.selectedPairs[idx] ?? 0];
      alightStopId = chosen.alight_stop.stop_id;
      alightStopSeq = chosen.alight_stop.seq ?? null;
      alightStopNameTc = chosen.alight_stop.name_tc;
      alightStopNameEn = chosen.alight_stop.name_en;
    } else if (l.alight_stop_id) {
      const fs = findAlightStopObj(l.stops || [], l.alight_stop_id, boardStopSeq ?? 0);
      if (fs) {
        alightStopId = fs.stop_id;
        alightStopSeq = fs.seq ?? null;
        alightStopNameTc = fs.name_tc;
        alightStopNameEn = fs.name_en;
      }
    }

    return {
      operator: l.operator,
      route_key: l.route_key,
      route_code: l.route?.route_code || l.route_key.split(":")[0],
      dest_tc: l.route?.dest_tc || "",
      dest_en: l.route?.dest_en || "",
      color: l.route?.extra?.color || null,
      board_stop_id: boardStopId,
      board_stop_seq: boardStopSeq,
      board_stop_name_tc: boardStopNameTc,
      board_stop_name_en: boardStopNameEn,
      alight_stop_id: alightStopId,
      alight_stop_seq: alightStopSeq,
      alight_stop_name_tc: alightStopNameTc,
      alight_stop_name_en: alightStopNameEn,
      ride_min: idx < segs.length ? l.ride_min || 10 : alightStopId ? l.ride_min || 10 : 0,
      manual_ride: Boolean(l._rideFromMemory),
      ride_hops: l._rideStats?.hops ?? null,
      ride_km: l._rideStats?.distanceKm ?? null,
      onboard_est_remaining_min: idx === 0 && tr.mode === "on_board" ? computeOnBoardRemainingMin() : null,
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

async function runEvaluation(container, forceRefresh, { silent = false, preserveOption = false } = {}) {
  const payload = buildEvaluationPayload();
  const resWrap = container.querySelector("#transfer-result-wrap");
  if (!payload || !resWrap) return;

  if (!silent) {
    resWrap.innerHTML = `<div class="card empty-state">${esc(t("loading"))}</div>`;
  }
  try {
    const ev = await api.transferEvaluate(payload.legs, payload.transfers, payload.mode, forceRefresh);
    state.transfer.evaluation = ev;
    state.transfer.lastEvalPayload = payload;
    if (!preserveOption) {
      state.transfer.selectedOptionIdx = 0;
    } else {
      const maxIdx = Math.max(0, (ev.journeys || []).length - 1);
      state.transfer.selectedOptionIdx = Math.min(state.transfer.selectedOptionIdx || 0, maxIdx);
    }
    renderEvaluationSection(container);
  } catch (err) {
    if (!silent) {
      resWrap.innerHTML = `<div class="card empty-state">${esc(err.message)}</div>`;
    }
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
        <div class="big-ico">${icon("clock", 28)}</div>
        <div>第 1 程目前未有實時班次資料（可能非服務時間）</div>
      </div>
    `;
    return;
  }

  const optIdx = Math.min(tr.selectedOptionIdx || 0, journeys.length - 1);
  const j = journeys[optIdx];

  const isDirect = Boolean(j.is_direct) || j.legs.length === 1;

  const optionPills = journeys
    .map((item, i) => {
      const prefix = item.has_estimated ? "~" : "";
      const optIso = tr.mode === "on_board" ? item.legs?.[0]?.alight_eta_iso : item.legs?.[0]?.board_eta_iso;
      const optClock = optIso ? ` ${formatClock(optIso)}` : "";
      const waitTag =
        !isDirect && item.total_transfer_wait_min !== null && item.total_transfer_wait_min !== undefined
          ? ` · ${t("wait_short")} ${prefix}${item.total_transfer_wait_min}${t("min_short")}`
          : "";
      const destTag =
        item.final_alight_eta_iso && !(isDirect && tr.mode === "on_board")
          ? ` · ${t("arr_short_chip")} ${prefix}${formatClock(item.final_alight_eta_iso)}`
          : "";
      return `
        <button type="button" class="chip mono ${i === optIdx ? "active" : ""}" data-opt-idx="${i}">
          ${esc(t("option_short_n", { n: i + 1 }))}${esc(optClock)}${esc(waitTag)}${esc(destTag)}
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

    let clockRowHtml = `<div class="tl-clock-row"><span class="muted small">${esc(t("no_eta"))}</span></div>`;
    if (i === 0 && tr.mode === "on_board" && jl.alight_eta_iso) {
      const inMinText =
        jl.alight_in_min <= 0 ? t("arriving") : `${jl.estimated ? t("approx_prefix") : ""}${jl.alight_in_min} ${t("min")}`;
      clockRowHtml = `
        <div class="tl-clock-row">
          <span class="tl-clock-pill mono">${icon("clock", 12)} ${esc(t("alight_arr_clock"))} ${jl.estimated ? "~" : ""}${esc(formatClock(jl.alight_eta_iso))}</span>
          <span class="small mono muted">(${esc(inMinText)})${jl.estimated ? ` · ${esc(t("status_estimated"))}` : ""}</span>
        </div>
      `;
    } else if (jl.board_eta_iso) {
      const inMinText =
        jl.board_in_min <= 0
          ? t("arriving")
          : `${jl.estimated ? t("approx_prefix") : ""}${jl.board_in_min} ${t("min")}`;
      const extraMeta = [
        jl.joint_operated && jl.eta_operator ? `${t("joint_badge")} · ${opLabel(jl.eta_operator)}` : "",
        jl.platform ? `${t("platform")} ${jl.platform}` : "",
        jl.estimated ? t("status_estimated") : "",
      ]
        .filter(Boolean)
        .join(" · ");
      clockRowHtml = `
        <div class="tl-clock-row">
          <span class="tl-clock-pill mono">${icon("clock", 12)} ${esc(t("arr_clock"))} ${jl.estimated ? "~" : ""}${esc(formatClock(jl.board_eta_iso))}</span>
          <span class="small mono muted">(${esc(inMinText)})${extraMeta ? ` · ${esc(extraMeta)}` : ""}</span>
        </div>
      `;
    }

    const boardStopLink = renderStopLink(lp.operator, lp.board_stop_id, lp.board_stop_name_tc, lp.board_stop_name_en, null, null, {
      route_key: lp.route_key,
      route_code: lp.route_code,
      color: lp.color,
      seq: lp.board_stop_seq ?? null,
    });
    const alightStopLink = alightName
      ? renderStopLink(lp.operator, lp.alight_stop_id, lp.alight_stop_name_tc, lp.alight_stop_name_en, null, null, {
          route_key: lp.route_key,
          route_code: lp.route_code,
          color: lp.color,
          seq: lp.alight_stop_seq ?? null,
        })
      : "";

    const isFinalLeg = i === j.legs.length - 1;
    const finalDestRowHtml =
      isFinalLeg && alightName && jl.alight_eta_iso
        ? `<div class="tl-dest-row mono">
             ${icon("flag", 13)}
             <span>${esc(t("arrive_dest_full"))}：${alightStopLink}</span>
             <span style="color:var(--accent)">${jl.estimated ? "~" : ""}${esc(formatClock(jl.alight_eta_iso))}</span>
           </div>`
        : "";

    timelineHtml += `
      <div class="tl-item">
        <span class="tl-dot" style="background:${lp.color || "var(--accent)"}"></span>
        <div class="row mb-8" style="margin-bottom:4px;align-items:flex-start">
          ${renderOpBadge(jl.joint_operated && jl.eta_operator ? jl.eta_operator : lp.operator)}
          ${renderRouteBadge(lp.operator, lp.route_code, lp.color)}
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:5px">
              <span class="fw-700">${esc(t("to_dest"))} ${esc(dest)}</span>
              ${jl.joint_operated ? `<span class="joint-badge">${esc(t("joint_badge"))}</span>` : ""}
            </div>
            ${clockRowHtml}
          </div>
        </div>
        ${
          i === 0 && tr.mode === "on_board"
            ? `<div class="muted small">落車站：${alightStopLink || esc(alightName)}</div>`
            : `<div class="muted small">上車站：${boardStopLink || esc(boardName)}${
                alightName
                  ? ` → 落車站：${alightStopLink} · ${esc(t("est_ride"))} ${jl.ride_min ?? lp.ride_min}${esc(t("min_short"))}${
                      lp.ride_hops && lp.ride_km != null ? ` (${esc(t("stops_dist_summary", { n: lp.ride_hops, km: Number(lp.ride_km).toFixed(1) }))})` : ""
                    }（${esc(t("arrive_short"))} ${esc(formatClock(jl.alight_eta_iso))}）`
                  : ""
              }</div>`
        }
        ${finalDestRowHtml}
      </div>
    `;

    if (i < j.transfers.length) {
      const segTr = j.transfers[i];
      const stLabel = t(`status_${segTr.status}`);
      const waitHeadline =
        segTr.wait_min !== null
          ? `${segTr.estimated ? t("approx_prefix") : ""}${t("wait_transfer")} ${segTr.wait_min} ${t("min")}`
          : stLabel;

      const prevAlightIso = j.legs[i]?.alight_eta_iso;
      const walkClockText = t("walk_to_clock", {
        m: segTr.walk_min,
        unit: t("min_short"),
        dist: segTr.walk_distance_m ?? "-",
        clock: formatClock(segTr.ready_iso),
      });
      const caughtOpTag = segTr.joint_operated && segTr.caught_operator ? ` (${opLabel(segTr.caught_operator)})` : "";
      const caughtText = segTr.caught_eta_iso
        ? ` → ${segTr.estimated ? t("est_bus_short") : t("caught_bus_short")} ${formatClock(segTr.caught_eta_iso)}${caughtOpTag}`
        : "";
      const backupText =
        segTr.backup_wait_min !== null && segTr.backup_wait_min !== undefined
          ? segTr.backup_eta_iso
            ? t("backup_hint_clock", { t: formatClock(segTr.backup_eta_iso), m: segTr.backup_wait_min })
            : t("backup_hint", { m: segTr.backup_wait_min })
          : "";

      let extraNote = "";
      if (segTr.status === "estimated") {
        if (segTr.estimate_source === "live_headway") {
          extraNote = `<div class="small" style="margin-top:4px;font-weight:500">${esc(
            t("est_live_headway_hint", { last: formatClock(segTr.last_official_eta_iso), hw: segTr.headway_min })
          )}</div>`;
        } else {
          extraNote = `<div class="small" style="margin-top:4px;font-weight:500">${esc(
            t("est_official_tt_hint", { hw: segTr.headway_min })
          )}</div>`;
        }
      } else if (segTr.status === "before_first_bus") {
        extraNote = `<div class="small" style="margin-top:4px;font-weight:500">${esc(
          t("before_first_bus_hint", { first_bus: segTr.first_bus || "-" })
        )}</div>`;
      } else if (segTr.status === "after_last_bus") {
        extraNote = `<div class="small" style="margin-top:4px;font-weight:500">${esc(
          t("after_last_bus_hint", { last_bus: segTr.last_bus || "-" })
        )}</div>`;
      } else if (segTr.status === "no_eta" && segTr.last_official_eta_iso) {
        extraNote = `<div class="small" style="margin-top:4px">官方最遠預報至 ${formatClock(segTr.last_official_eta_iso)}</div>`;
      }

      timelineHtml += `
        <div class="tl-wait-box ${esc(segTr.status)}">
          <div class="row-between">
            <span class="wait-big">${esc(waitHeadline)}</span>
            <span class="fw-700 small">${esc(stLabel)}</span>
          </div>
          <div class="small mono row" style="margin-top:4px;gap:5px;flex-wrap:wrap">
            ${icon("walk", 13)}
            <span>${prevAlightIso ? `${esc(t("arrive_transfer_short"))} ${esc(formatClock(prevAlightIso))} · ` : ""}${esc(walkClockText)}${esc(caughtText)}</span>
          </div>
          ${extraNote}
          ${
            segTr.missed_by_min
              ? `<div class="small" style="margin-top:3px;opacity:0.9">${esc(t("missed_hint", { m: segTr.missed_by_min }))}</div>`
              : ""
          }
          ${
            backupText
              ? `<div class="small mono" style="margin-top:2px;opacity:0.88">${esc(backupText)}</div>`
              : ""
          }
        </div>
      `;
    }
  }

  const defaultTitle =
    isDirect && payload.legs[0]
      ? `${payload.legs[0].route_code} · ${pickLang(payload.legs[0].alight_stop_name_tc, payload.legs[0].alight_stop_name_en) || pickLang(payload.legs[0].dest_tc, payload.legs[0].dest_en)}`
      : payload.legs.map((l) => l.route_code).join(" → ");
  const firstIso = tr.mode === "on_board" ? j.legs?.[0]?.alight_eta_iso : j.legs?.[0]?.board_eta_iso;
  const lastLeg = j.legs?.[j.legs.length - 1];
  const hasFinalDest = Boolean(j.final_alight_eta_iso);
  const lastIso = j.final_alight_eta_iso || lastLeg?.board_eta_iso;
  const startLabel = tr.mode === "on_board" ? t("arrive_transfer_short") : t("first_leg_short");
  const endLabel = hasFinalDest ? t("arrive_dest_short") : t("last_leg_board_short");
  const summaryClockLine =
    isDirect && tr.mode === "on_board"
      ? firstIso
        ? `${t("arrive_dest_full")} ${formatClock(firstIso)}`
        : ""
      : firstIso
      ? lastIso
        ? `${startLabel} ${formatClock(firstIso)} → ${endLabel} ${lastLeg?.estimated ? "~" : ""}${formatClock(lastIso)}`
        : `${startLabel} ${formatClock(firstIso)} → ${t("status_no_eta")}`
      : "";
  const journeyPillHtml =
    !isDirect && j.total_journey_min != null
      ? `<span class="tl-journey-pill mono">${esc(t("total_journey", { m: j.total_journey_min }))}</span>`
      : "";

  const headlineHtml = isDirect
    ? tr.mode === "on_board"
      ? `<span>${esc(t("onboard_direct_label"))}：</span><span class="mono" style="color:var(--accent)">${
          j.legs?.[0]?.alight_in_min != null
            ? j.legs[0].alight_in_min <= 0
              ? esc(t("arriving"))
              : `${j.legs[0].alight_in_min} ${esc(t("min"))}`
            : esc(t("no_eta"))
        }</span>`
      : `<span>${esc(t("direct_ride_label"))}：</span><span class="mono" style="color:var(--accent)">${
          j.total_journey_min != null ? `${esc(t("approx_prefix"))}${j.total_journey_min} ${esc(t("min"))}` : esc(t("no_eta"))
        }</span>`
    : `<span>${esc(t("total_wait"))}：</span><span class="mono" style="color:var(--accent)">${
        j.total_transfer_wait_min !== null && j.total_transfer_wait_min !== undefined
          ? `${j.has_estimated ? esc(t("approx_prefix")) : ""}${j.total_transfer_wait_min} ${esc(t("min"))}`
          : esc(t("no_eta"))
      }</span>${journeyPillHtml}`;

  resWrap.innerHTML = `
    <div class="card">
      <div class="row-between mb-8" style="flex-wrap:wrap;gap:8px;align-items:flex-start">
        <div class="tl-summary-block">
          <div class="fw-700 row" style="flex-wrap:wrap;gap:6px">
            ${icon("clock", 15)}
            ${headlineHtml}
          </div>
          ${summaryClockLine ? `<div class="tl-summary-sub mono">${esc(summaryClockLine)}</div>` : ""}
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="btn-save-transfer">${icon("star", 14)} ${esc(isDirect ? t("save_trip") : t("save_transfer"))}</button>
      </div>

      <div class="chip-row">${optionPills}</div>
      <div class="timeline">${timelineHtml}</div>
    </div>
  `;

  bindStopLinks(resWrap);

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
