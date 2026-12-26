export const PRESET_LOCATIONS = [
  { name_tc: "旺角", name_en: "Mong Kok", lat: 22.3193, lng: 114.1694 },
  { name_tc: "中環", name_en: "Central", lat: 22.2819, lng: 114.1583 },
  { name_tc: "金鐘", name_en: "Admiralty", lat: 22.2790, lng: 114.1655 },
  { name_tc: "銅鑼灣", name_en: "Causeway Bay", lat: 22.2801, lng: 114.1850 },
  { name_tc: "尖沙咀", name_en: "Tsim Sha Tsui", lat: 22.2974, lng: 114.1722 },
  { name_tc: "沙田", name_en: "Sha Tin", lat: 22.3824, lng: 114.1879 },
  { name_tc: "大埔墟", name_en: "Tai Po Market", lat: 22.4446, lng: 114.1704 },
  { name_tc: "屯門", name_en: "Tuen Mun", lat: 22.3952, lng: 113.9731 },
  { name_tc: "元朗", name_en: "Yuen Long", lat: 22.4460, lng: 114.0348 },
];

function loadPref(key, fallback) {
  try {
    const v = localStorage.getItem(`hktg_${key}`);
    return v !== null ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

export function savePref(key, val) {
  try {
    localStorage.setItem(`hktg_${key}`, JSON.stringify(val));
  } catch {
    // ignore storage errors
  }
}

const defaultTheme =
  loadPref("theme", null) ||
  (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

const loadedTransferDraft = loadPref("transfer_draft", {
  mode: "before_boarding",
  legs: [
    { operator: "", route_key: "", route: null, stops: [], board_stop_id: "", alight_stop_id: "", ride_min: 15 },
  ],
  candidates: null,
  selectedPairs: {},
  walkOverrides: {},
  evaluation: null,
  selectedOptionIdx: 0,
  setupCollapsed: false,
});

// Clean up legacy 2-empty-leg drafts into a crisp 1-leg starting state
if (
  Array.isArray(loadedTransferDraft.legs) &&
  loadedTransferDraft.legs.length > 1 &&
  loadedTransferDraft.legs.every((l) => !l.operator || !l.route_key)
) {
  loadedTransferDraft.legs = [
    { operator: "", route_key: "", route: null, stops: [], board_stop_id: "", alight_stop_id: "", ride_min: 15 },
  ];
}

export const state = {
  tab: "nearby",
  lang: loadPref("lang", "tc"),
  theme: defaultTheme,
  location: loadPref("location", PRESET_LOCATIONS[0]),
  radius: loadPref("radius", 400),
  nearbyOperators: [],
  showMap: false,
  nearbyData: null,
  bookmarkGroups: [],
  activeGroupId: null,
  defaultBookmarkGroupId: loadPref("default_bm_group_id", null),
  lastBookmarkGroupId: loadPref("last_bm_group_id", null),
  bookmarksEditMode: false,
  searchQuery: "",
  searchOperators: [],
  searchResults: null,
  transfer: loadedTransferDraft,
  countdown: 60,
};

export function persistTransferDraft() {
  savePref("transfer_draft", {
    mode: state.transfer.mode,
    legs: state.transfer.legs.map((l) => ({
      operator: l.operator,
      route_key: l.route_key,
      route: l.route,
      stops: [],
      board_stop_id: l.board_stop_id || "",
      alight_stop_id: l.alight_stop_id || "",
      current_stop_id: l.current_stop_id || "",
      ride_min: l.ride_min,
    })),
    candidates: null,
    selectedPairs: state.transfer.selectedPairs,
    walkOverrides: state.transfer.walkOverrides,
    evaluation: null,
    selectedOptionIdx: 0,
    setupCollapsed: Boolean(state.transfer.setupCollapsed),
  });
}
