const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const i18n = window.CodexUsageI18n;
const t = (key, values) => i18n.t(key, values);

const FILTER_FIELDS = {
  mode: { selector: "#filterMode", labelKey: "filter.mode" },
  date: { selector: "#filterDate", labelKey: "filter.date" },
  model: { selector: "#filterModel", labelKey: "filter.model" },
  source: { selector: "#filterSource", labelKey: "filter.source" },
  agent_type: { selector: "#filterAgent", labelKey: "filter.agent" },
  project: { selector: "#filterProject", labelKey: "filter.project" },
  confidence: { selector: "#filterConfidence", labelKey: "filter.confidence" }
};
const FILTER_LABEL_KEYS = { session_id: "filter.session" };
const fieldLabel = (key) => t(FILTER_FIELDS[key]?.labelKey || FILTER_LABEL_KEYS[key] || `dimension.${key}`);
const dimensionLabel = (key) => t(`dimension.${key}`);
const rangeLabel = (key) => t(`range.${key}Long`);
const DISPLAY_PREFERENCES_KEY = "codex-usage-display-preferences";
const DISPLAY_PREFERENCE_DEFAULTS = Object.freeze({
  fontSize: "comfortable",
  density: "balanced",
  theme: "system",
  motion: "system"
});
const DISPLAY_PREFERENCE_VALUES = Object.freeze({
  fontSize: ["compact", "comfortable", "large"],
  density: ["compact", "balanced", "relaxed"],
  theme: ["system", "light", "dark"],
  motion: ["system", "reduce"]
});

function readStorage(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStorage(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

function removeStorage(key) {
  try { localStorage.removeItem(key); } catch {}
}

function normalizeDisplayPreferences(value = {}) {
  const normalized = { ...DISPLAY_PREFERENCE_DEFAULTS };
  for (const [key, allowed] of Object.entries(DISPLAY_PREFERENCE_VALUES)) {
    if (allowed.includes(value?.[key])) normalized[key] = value[key];
  }
  return normalized;
}

function loadDisplayPreferences() {
  let saved = {};
  try { saved = JSON.parse(readStorage(DISPLAY_PREFERENCES_KEY) || "{}"); } catch {}
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) saved = {};
  const legacyTheme = readStorage("codex-usage-theme");
  if (!DISPLAY_PREFERENCE_VALUES.theme.includes(saved?.theme) && ["light", "dark"].includes(legacyTheme)) saved.theme = legacyTheme;
  return normalizeDisplayPreferences(saved);
}

let displayPreferences = loadDisplayPreferences();

function syncSettingsForm() {
  $$('[data-setting]').forEach((input) => {
    const key = input.dataset.setting;
    const value = key === "locale" ? i18n.getLocale() : displayPreferences[key];
    input.checked = input.value === value;
  });
}

function applyDisplayPreferences({ persist = false } = {}) {
  const root = document.documentElement;
  root.dataset.fontSize = displayPreferences.fontSize;
  root.dataset.density = displayPreferences.density;
  if (displayPreferences.theme === "system") root.removeAttribute("data-theme");
  else root.dataset.theme = displayPreferences.theme;
  if (displayPreferences.motion === "system") root.removeAttribute("data-motion");
  else root.dataset.motion = displayPreferences.motion;

  if (persist) {
    writeStorage(DISPLAY_PREFERENCES_KEY, JSON.stringify(displayPreferences));
    if (displayPreferences.theme === "system") removeStorage("codex-usage-theme");
    else writeStorage("codex-usage-theme", displayPreferences.theme);
  }
  syncSettingsForm();
}

function updateDisplayPreference(key, value) {
  if (!DISPLAY_PREFERENCE_VALUES[key]?.includes(value)) return;
  displayPreferences = normalizeDisplayPreferences({ ...displayPreferences, [key]: value });
  applyDisplayPreferences({ persist: true });
}

function resetDisplayPreferences() {
  displayPreferences = { ...DISPLAY_PREFERENCE_DEFAULTS };
  removeStorage(DISPLAY_PREFERENCES_KEY);
  removeStorage("codex-usage-theme");
  applyDisplayPreferences();
  toast(t("settings.resetComplete"));
}

const state = {
  view: "overview",
  viewVisited: { overview: true, daily: false, details: false, analytics: false },
  overviewRange: "7d",
  customRange: null,
  customRangeLoading: false,
  customRangeError: "",
  detailRange: "30d",
  selectedWindow: null,
  detailDimension: "model",
  filters: {},
  status: null,
  connectedAt: null,
  disconnected: false,
  hourlyLoaded: false,
  hourlyDate: "",
  followHourlyDate: true,
  hourlyNavigationDirection: 0,
  hourlyPoints: [],
  hourlyPointDate: "",
  pulsePoints: [],
  pulseDate: "",
  monthCursor: null,
  selectedDate: "",
  monthReport: null,
  dailyInitialSelection: true,
  pricing: null,
  filterOptions: null,
  dataRevision: null,
  pendingDataRefresh: false,
  statusQualityNotes: [],
  dataQualityNotes: [],
  sessionSearch: "",
  sessionView: "list",
  sessionOffset: 0,
  sessionQueryKey: "",
  treeItems: [],
  treeCollapsed: new Set(),
  requestSerial: { status: 0, pricing: 0, overview: 0, hourly: 0, hourlyContext: 0, daily: 0, day: 0, breakdown: 0, sessions: 0, estimates: 0 }
};

const responseCache = new Map();
const revisions = new WeakMap();
const inflightRequests = new Map();
const SESSION_PAGE_SIZE = {list: 100, tree: 20};
const DATA_CACHE_LIMIT = 128;
const DATA_CACHE_TTL = 5 * 60_000;
const VISIBLE_STATUS_POLL_MS = 30_000;
const HIDDEN_STATUS_POLL_MS = 10 * 60_000;
let cacheGeneration = 0;
let statusPollTimer = null;
let statusPollRunning = false;
let sessionSearchTimer = null;
let hourlyContextTimer = null;

const reducedMotion = () => displayPreferences.motion === "reduce" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const pad2 = (value) => String(value).padStart(2, "0");
const dateKey = (date) => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
const dateFromKey = (value) => {
  const [year, month, day] = String(value).split("-").map(Number);
  return new Date(year, month - 1, day);
};
const addDays = (value, amount) => {
  const date = typeof value === "string" ? dateFromKey(value) : new Date(value);
  date.setDate(date.getDate() + amount);
  return date;
};
let measurementTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const minuteFormatter = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: measurementTimezone, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
let ledgerClock = minuteFormatter();
const measuredMinute = (date) => {
  const parts = Object.fromEntries(ledgerClock.formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
};
const measuredDateKey = (date) => measuredMinute(date).slice(0, 10);
const todayKey = () => measuredDateKey(new Date());
const accountingMonth = () => dateFromKey(`${todayKey().slice(0, 7)}-01`);
const emptyUsage = () => ({ input: 0, cached_input: 0, cache_write_input: 0, output: 0, reasoning_output: 0, total: 0 });
const usageTotal = (usage = {}) => Number(usage.total || (Number(usage.input || 0) + Number(usage.output || 0)) || 0);

function latestCompleteHour(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en",{timeZone:measurementTimezone,minute:"2-digit",second:"2-digit"}).formatToParts(now).map(p=>[p.type,p.value]));
  return new Date(now.getTime() - Number(parts.minute)*60000 - Number(parts.second)*1000 - now.getMilliseconds() - 3600000);
}

function normalizeHourlyDate(value, now = new Date()) {
  const fallback = measuredDateKey(latestCompleteHour(now));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return fallback;
  const parsed = dateFromKey(value);
  if (Number.isNaN(parsed.getTime()) || dateKey(parsed) !== value || value > measuredDateKey(now)) return fallback;
  return value;
}

function hourlyWindow(selectedDate = state.hourlyDate, now = new Date()) {
  const date = normalizeHourlyDate(selectedDate, now);
  const chartStart = dateFromKey(date);
  const dayEnd = addDays(chartStart, 1);
  const currentHour = new Date(now);
  currentHour.setMinutes(0, 0, 0);
  const chartEnd = date === dateKey(now) && currentHour < dayEnd ? currentHour : dayEnd;
  return {
    date,
    chartStart,
    chartEnd,
    completeHours: Math.max(0, Math.round((chartEnd.getTime() - chartStart.getTime()) / 60 / 60_000))
  };
}

function formatClock(value) {
  return value.toLocaleTimeString(i18n.getLocale(), { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: measurementTimezone });
}

function formatHourWindow(start, end) {
  if (state.hourlyWindow?.boundaries) {
    const format = (value) => i18n.formatDateTime(value, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: measurementTimezone, timeZoneName: "shortOffset" });
    return `${format(start)}–${format(end)}`;
  }
  const dateTime = (value) => `${i18n.formatDate(value, { month: "short", day: "numeric", timeZone: measurementTimezone })} ${formatClock(value)}`;
  return `${dateTime(start)}–${measuredDateKey(start) === measuredDateKey(end) ? formatClock(end) : dateTime(end)}`;
}

function fillCompleteHours(rawPoints, windows) {
  const byHour = new Map((rawPoints || []).map((point) => [new Date(point.time).getTime(), point]));
  return Array.from({ length: windows.completeHours }, (_, index) => {
    const start = windows.boundaries?.[index] || new Date(windows.chartStart.getTime() + index * 60 * 60_000);
    const end = windows.boundaries?.[index + 1] || new Date(start.getTime() + 60 * 60_000);
    const existing = byHour.get(start.getTime());
    return { date: start.toISOString(), start, end, usage: existing?.usage || emptyUsage(), modes: existing?.modes };
  });
}

function rangeBounds(range) {
  if (range === "selection" && state.selectedWindow) {
    if (state.filters.date) return {};
    const { since, until } = state.selectedWindow;
    return { since, until, label: spanLabel(since, until) };
  }
  if (range === "custom") {
    if (state.filters.date) return {};
    const { since, until } = state.customRange;
    return { since, until, label: `${since.replace("T", " ")} → ${until.replace("T", " ")}` };
  }
  if (range === "all") return { label: rangeLabel("all") };
  const today = dateFromKey(todayKey());
  const days = range === "today" ? 1 : range === "7d" ? 7 : 30;
  return {
    since: dateKey(addDays(today, -(days - 1))),
    until: dateKey(addDays(today, 1)),
    label: rangeLabel(range)
  };
}

function spanLabel(since, until) {
  const display = value => value.endsWith("Z")
    ? i18n.formatDateTime(value, { timeZone: measurementTimezone, timeZoneName: "shortOffset" })
    : value.replace("T", " ");
  return t("export.span", { start: display(since), end: display(until) });
}

// Use the accounting window itself, not the browser's local clock. In
// particular the two 01:00 buckets on a DST transition are different instants.
function openDetailRange(range, window = null) {
  state.detailRange = range;
  state.selectedWindow = window;
  if (window) delete state.filters.date;
  state.sessionSearch = "";
  clearTimeout(sessionSearchTimer);
  $("#sessionSearch").value = "";
  $("#sessionSearchClear").classList.add("hidden");
  state.sessionOffset = 0;
  resetDataSelections();
  syncFilterForm();
  renderFilterChips();
  switchView("details");
  $("#tab-details").focus({ preventScroll: true });
}

function syncCustomRangeControls() {
  const active = state.overviewRange === "custom" && !state.filters.date;
  $("#customRangeForm").hidden = !active;
  $("#overviewExactTotal").hidden = !active;
  $("#customRangeHint").textContent = t("range.hint", { zone: measurementTimezone });
  const pending = state.customRange && ($("#rangeStart").value !== state.customRange.since || $("#rangeEnd").value !== state.customRange.until);
  const status = $("#customRangeStatus");
  status.textContent = pending ? t("range.pending") : state.customRangeLoading ? t("range.querying") : "";
  status.hidden = !status.textContent;
  $("#queryRange").disabled = state.customRangeLoading;
  $("#customRangeError").textContent = state.customRangeError;
  $("#customRangeError").hidden = !state.customRangeError;
}

function openCustomRange() {
  if (!state.customRange) {
    const now = new Date();
    state.customRange = { since: measuredMinute(new Date(now.getTime() - 60 * 60_000)), until: measuredMinute(now) };
    if (state.customRange.since >= state.customRange.until) {
      state.customRange.since = measuredMinute(new Date(now.getTime() - 24 * 60 * 60_000));
    }
  }
  $("#rangeStart").value = state.customRange.since;
  $("#rangeEnd").value = state.customRange.until;
  state.customRangeError = "";
}

function queryCustomRange(event) {
  event.preventDefault();
  if (!$("#customRangeForm").reportValidity()) return;
  const since = $("#rangeStart").value;
  const until = $("#rangeEnd").value;
  if (since >= until) {
    state.customRangeError = t("range.orderError");
    syncCustomRangeControls();
    $("#rangeEnd").focus();
    return;
  }
  state.customRange = { since, until };
  state.detailRange = "custom";
  state.customRangeError = "";
  state.pulseDate = "";
  loadOverview();
}

function syncRangeControls() {
  syncCustomRangeControls();
  const selectedDate = state.filters.date || "";
  $$('[data-overview-range]').forEach((button) => {
    const selected = !selectedDate && button.dataset.overviewRange === state.overviewRange;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  $$('[data-detail-range]').forEach((button) => {
    const selected = !selectedDate && button.dataset.detailRange === state.detailRange;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  const picker = $("#detailDatePicker");
  if (!picker) return;
  picker.value = selectedDate;
  picker.max = todayKey();
  $(".details-date-picker").classList.toggle("selected", Boolean(selectedDate));
  $("#detailDateLabel").textContent = selectedDate
    ? i18n.formatDate(dateFromKey(selectedDate), { year: "numeric", month: "short", day: "numeric" })
    : t("details.pickDate");
}

function monthBounds(cursor = state.monthCursor || accountingMonth()) {
  const start = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const end = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  return { since: dateKey(start), until: dateKey(end) };
}

function currentBounds() {
  if (state.view === "daily") return monthBounds();
  if (state.view === "details" || state.view === "analytics") return rangeBounds(state.detailRange);
  return rangeBounds(state.overviewRange);
}

const formatToken = (value = 0) => {
  const number = Number(value || 0);
  const absolute = Math.abs(number);
  if (absolute >= 1e12) return `${(number / 1e12).toFixed(absolute >= 1e13 ? 1 : 2)}T`;
  if (absolute >= 1e9) return `${(number / 1e9).toFixed(absolute >= 1e10 ? 1 : 2)}B`;
  if (absolute >= 1e6) return `${(number / 1e6).toFixed(absolute >= 1e7 ? 1 : 2)}M`;
  if (absolute >= 1e3) return `${(number / 1e3).toFixed(absolute >= 1e4 ? 1 : 2)}K`;
  return i18n.formatNumber(number);
};
const fullToken = (value = 0) => i18n.formatNumber(Number(value || 0));
const formatUSD = (value = "0") => {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) return "—";
  if (amount > 0 && amount < .000001) return "<$0.000001";
  const digits = amount >= 100 ? 2 : amount >= 1 ? 2 : amount >= .01 ? 3 : 6;
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
};
// Keep small nonzero costs and incomplete coverage visibly distinct from
// free usage and 100% pricing, even on very large ledgers.
const formatPercent = (value = 0) => {
  if (value > 0 && value < .0005) return "<0.1%";
  if (value < 1 && value >= .9995) return ">99.9%";
  return `${(Number(value || 0) * 100).toFixed(1)}%`;
};
const localTime = (value) => value ? i18n.formatDateTime(value, {timeZone:measurementTimezone}) : "—";
const shortId = (value = "") => value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value || "—";
const shortPath = (value = "") => {
  const parts = String(value).split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || value || t("common.notRecorded");
};
const escapeHTML = (value = "") => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char]));
const confidenceLabel = (value) => {
  if (!value) return "—";
  const key = `confidence.${value}`;
  const translated = t(key);
  return translated === key ? value : translated;
};

async function api(path, options = {}) {
  const method = String(options.method || "GET").toUpperCase();
  const cacheable = method === "GET" && path !== "/api/v1/pricing" && !path.startsWith("/api/v1/status") && !path.startsWith("/api/v1/warnings") && !path.startsWith("/api/v1/updates");
  const requestGeneration = cacheGeneration;
  const key = `${requestGeneration}:${method} ${path}`;
  if (cacheable) {
    const cached = responseCache.get(key);
    if (cached) {
      responseCache.delete(key);
      if (cached.expires > Date.now()) {
        responseCache.set(key, cached);
        return cached.payload;
      }
    }
    if (inflightRequests.has(key)) return inflightRequests.get(key);
  }
  const request = (async () => {
    const response = await fetch(path, { cache: "no-store", ...options });
    const body = await response.text();
    let payload = null;
    if (body) {
      try { payload = JSON.parse(body); } catch { payload = body; }
    }
    if (!response.ok) {
      const message = payload && typeof payload === "object" ? payload.error : payload;
      const error = new Error(message || `${response.status} ${response.statusText}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    const revision = response.headers.get("X-Data-Revision");
    if (revision != null && payload && typeof payload === "object") revisions.set(payload, revision);
    if (cacheable && requestGeneration === cacheGeneration) {
      if (responseCache.size >= DATA_CACHE_LIMIT) responseCache.delete(responseCache.keys().next().value);
      responseCache.set(key, { payload, expires: Date.now() + DATA_CACHE_TTL });
    }
    return payload;
  })();
  if (cacheable) inflightRequests.set(key, request);
  try {
    return await request;
  } finally {
    if (cacheable) inflightRequests.delete(key);
  }
}

function invalidateDataCache() {
  cacheGeneration += 1;
  responseCache.clear();
}

function filterQuery(extra = {}, filters = state.filters) {
  const query = new URLSearchParams();
  const values = { ...filters, ...extra };
  if (filters.date) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(values.since || ""))) delete values.since;
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(values.until || ""))) delete values.until;
  }
  for (const [key, value] of Object.entries(values)) {
    if (key === "label") continue;
    if (value !== undefined && value !== null && value !== "") query.set(key, value);
  }
  return query.toString();
}

function apiURL(path, extra = {}, filters = state.filters) {
  const query = filterQuery({ ...extra, ...(["/api/v1/cost-estimate", "/api/v1/sessions", "/api/v1/session-estimates", "/api/v1/session-tree"].includes(path) ? { cost_basis: "codex_fast_weighted" } : {}) }, filters);
  return query ? `${path}?${query}` : path;
}


function modesFor(row = {}) {
  if (row.modes) return row.modes;
  const usage = row.usage || emptyUsage();
  return { regular: usage, fast: emptyUsage(), ultrafast: emptyUsage(), unknown: usage };
}
function acceleratedText(row) {
  const modes = modesFor(row);
  const ultra = usageTotal(modes.ultrafast);
  const fast = usageTotal(modes.fast) - ultra;
  return `Fast ${formatToken(fast)}` + (ultra ? ` / Ultrafast ${formatToken(ultra)}` : "");
}
function modeText(row = {}) {
  return `${t("mode.totalTokens")} ${formatToken(usageTotal(row.usage))} / ${acceleratedText(row)}`;
}
function modeDetail(row = {}, compact = false) {
  const m = modesFor(row);
  const unknown = usageTotal(m.unknown);
  const fast = `<span class="mode-fast">${acceleratedText(row)}</span>`;
  const note = unknown ? `<span class="mode-unknown" title="${escapeHTML(t("mode.unknownNote", { tokens: fullToken(unknown) }))}">${t("mode.unknownShort", { tokens: formatToken(unknown) })}</span>` : "";
  const regular = unknown ? t("mode.regularAssumed") : t("mode.regular");
  return compact ? fast + note : `<span>${regular} ${formatToken(usageTotal(m.regular))}</span> / ${fast}${note ? ` · ${note}` : ""}`;
}
function costRulesDate(report = {}) {
  const date = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || "")
    ? i18n.formatDate(dateFromKey(value), {year: "numeric", month: "long", day: "numeric"}) : "—";
  return t("mode.ruleDates", {apiDate: date(report.catalog_as_of), fastDate: date(report.fast_rules_as_of)});
}
function costModes(estimate = {}) {
  if (!Number(estimate.priced_tokens)) return "";
  const ultra = Number(estimate.ultrafast_mode_usd || 0);
  const fast = Number(estimate.fast_mode_usd || 0) - ultra;
  return `${t("mode.regular")} ${formatUSD(estimate.regular_mode_usd ?? estimate.usd ?? 0)} / Fast ${formatUSD(fast)}` +
    (ultra ? ` / Ultrafast ${formatUSD(ultra)}` : "");
}
document.addEventListener("click", (event) => {
  const button = event.target.closest?.("[data-mode-filter]");
  if (!button) return;
  state.filters.mode = button.dataset.modeFilter;
  resetDataSelections(); syncFilterForm(); renderFilterChips(); loadCurrentView();
});

function estimateTokens(estimate = {}) {
  return Number(estimate.priced_tokens || 0) + Number(estimate.unpriced_tokens || 0);
}

function estimateLabel(estimate = {}) {
  const total = estimateTokens(estimate);
  if (!total) return t("dynamic.estimateNone");
  const base = t("dynamic.priced", { coverage: formatPercent(estimate.coverage_ratio) });
  return estimate.unpriced_tokens ? `${base} · ${t("dynamic.unpricedSuffix", { tokens: formatToken(estimate.unpriced_tokens) })}` : base;
}

function estimateDisplay(estimate = {}) {
  if (!estimateTokens(estimate)) return "—";
  if (!Number(estimate.priced_tokens)) return t("dynamic.unpriced");
  return formatUSD(estimate.usd);
}

function reasonSummary(estimate = {}) {
  const reasons = estimate.reasons || [];
  if (!reasons.length) return "";
  return [...new Set(reasons.map((reason) => {
    const key = `reason.${reason.kind}`;
    const translated = t(key);
    return translated === key ? reason.kind : translated;
  }))].join(i18n.getLocale() === "en" ? ", " : "、");
}

function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.toggle("error", isError);
  node.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 4200);
}

function renderQualityBanner() {
  const banner = $("#coverageBanner");
  const notes = [...new Set([...state.statusQualityNotes, ...state.dataQualityNotes].filter(Boolean))];
  banner.classList.toggle("hidden", notes.length === 0);
  $("#coverageText").textContent = notes.join(" · ");
}

function showOfflineStatus() {
  state.disconnected = true;
  $("#connectionBanner").hidden = false;
  $("#lastConnected").textContent = state.connectedAt
    ? t("status.stale", {time: localTime(state.connectedAt)})
    : t("status.unavailable");
  $("#machinePill").title = $("#sourceStatus").textContent = t("status.offline");
  $("#machinePill").setAttribute("aria-label", t("status.offline"));
  $("#sourceDot").className = "status-dot warn";
  $(".scan-icon").classList.remove("spin");
  $("#scanButton").disabled = true;
}

async function loadStatus() {
  const serial = ++state.requestSerial.status;
  let payload;
  try {
    payload = await api("/api/v1/status", { signal: AbortSignal.timeout?.(15000) });
    if (!payload?.status) throw new Error(t("status.offline"));
  } catch (error) {
    if (serial !== state.requestSerial.status) return false;
    showOfflineStatus();
    throw error;
  }
  if (serial !== state.requestSerial.status) return false;
  const recovered = state.disconnected;
  state.connectedAt = new Date();
  state.disconnected = false;
  $("#connectionBanner").hidden = true;
  state.status = payload;
  const status = payload.status || {};
  if (status.accounting_timezone && status.accounting_timezone !== measurementTimezone) {
    measurementTimezone = status.accounting_timezone;
    ledgerClock = minuteFormatter();
  }
  syncCustomRangeControls();
  $("#measurementTimezone").textContent = t("time.measurement", {zone:measurementTimezone});
  const revision = status.data_revision == null ? null : String(status.data_revision);
  const revisionChanged = (state.dataRevision !== null && revision !== null && revision !== state.dataRevision) || (state.pricingRevision != null && payload.pricing_revision != null && state.pricingRevision !== payload.pricing_revision);
  state.pricingRevision = payload.pricing_revision;
  const closedHour = latestCompleteHour().getTime();
  const clockChanged = state.closedHour != null && state.closedHour !== closedHour;
  if (clockChanged && state.followHourlyDate) state.hourlyDate = "";
  state.closedHour = closedHour;
  if (recovered || revisionChanged) state.filterOptions = null;
  if (recovered || revisionChanged || clockChanged) invalidateDataCache();
  state.dataRevision = revision;
  const machine = status.machine || {};
  const machineName = machine.label || machine.hostname || t("common.localMachine");
  $("#machineLabel").textContent = machineName;
  $("#machinePill").setAttribute("aria-label", t("dynamic.machineAria", { machine: machineName }));
  $("#machineId").textContent = shortId(machine.id || "");
  $("#machineId").title = machine.id || "";
  $("#lastScan").textContent = localTime(status.last_scan);
  const attempt = payload.last_attempt;
  const skipped = Number(attempt?.blocked_files || 0);
  const unhealthy = skipped > 0 || attempt?.failed;
  const source = skipped ? "scan.partial" : attempt?.failed ? "scan.failed" : payload.scanning ? "scan.running" : "dynamic.jsonlOnly";
  const files = payload.scan_progress;
  const remaining = files && t("scan.remaining", {
    count: i18n.formatNumber(Math.max(0, files.total - files.checked)),
    total: i18n.formatNumber(files.total)
  });
  const scanState = remaining ? (files.homes > 1 ? `${files.home}/${files.homes} · ${remaining}` : remaining) : t(source);
  $("#sourceStatus").textContent = scanState;
  $("#machinePill").title = `${machineName} · ${scanState}`;
  $("#sourceDot").className = "status-dot " + (unhealthy || status.warning_count ? "warn" : payload.scanning || !status.last_scan ? "neutral" : "live");
  const progress = status.mode_backfill || [];
  const modeStatus = progress.some(p => p.state === "unavailable") ? "mode.unavailable" :
    progress.some(p => p.state !== "complete" || p.last_id < p.target_id) ? "mode.backfill" :
    progress.length ? "mode.checked" : "mode.jsonlOnly";
  $("#modeProgress").textContent = t(modeStatus);
  $("#versionLabel").textContent = `v${payload.version || "—"}`;
  $("#scanButton").disabled = Boolean(payload.scanning);
  $(".scan-icon").classList.toggle("spin", Boolean(payload.scanning));

  const notes = [];
  if (unhealthy) {
    notes.push(skipped ? t("scan.skipped", { count: i18n.formatNumber(skipped) }) : t("scan.failed"));
    if (status.last_scan) notes.push(`${t("provenance.lastScan")} ${localTime(status.last_scan)}`);
  }
  if (status.accounting_upgrade_note) notes.push(t("accounting.upgradeNote"));
  if (status.warning_count) notes.push(t("dynamic.warningCount", { count: i18n.formatNumber(status.warning_count) }));
  for (const home of status.codex_homes || []) {
    if (home.warning) notes.push(i18n.getLocale() === "en" ? `${t("warning.raw")}: ${home.warning}` : home.warning);
  }
  state.statusQualityNotes = notes;
  renderQualityBanner();
  return recovered || revisionChanged || clockChanged;
}

function hydrateSelect(selector, items, placeholder) {
  const select = $(selector);
  const selected = select.value;
  const values = [...new Set((items || []).map((item) => typeof item === "string" ? item : item.key).filter(Boolean))];
  select.innerHTML = `<option value="">${escapeHTML(placeholder)}</option>${values.map((value) => `<option value="${escapeHTML(value)}">${escapeHTML(value)}</option>`).join("")}`;
  if (selected && !values.includes(selected)) select.add(new Option(selected, selected));
  select.value = selected;
}

function renderFilterOptions() {
  if (!state.filterOptions) return;
  hydrateSelect("#filterModel", state.filterOptions.models, t("filter.allModels"));
  hydrateSelect("#filterSource", state.filterOptions.sources, t("filter.allSources"));
  hydrateSelect("#filterProject", state.filterOptions.projects, t("filter.allProjects"));
}

async function loadFilterOptions({ force = false } = {}) {
  if (state.filterOptions && !force) {
    renderFilterOptions();
    return;
  }
  try {
    state.filterOptions = await api("/api/v1/dimensions");
    renderFilterOptions();
  } catch (error) {
    toast(t("dynamic.filterLoadError", { error: error.message }), true);
  }
}

function renderFilterChips() {
  const entries = Object.entries(state.filters).filter(([, value]) => value);
  $("#filterContext").classList.toggle("hidden", entries.length === 0);
  $("#filterCount").classList.toggle("hidden", entries.length === 0);
  $("#filterCount").textContent = entries.length;
  $("#filterChips").innerHTML = entries.map(([key, value]) => {
    const display = key === "date" ? i18n.formatDate(dateFromKey(value), { year: "numeric", month: "short", day: "numeric" })
      : key === "empty" ? t("details.missing")
      : key === "project" ? shortPath(value)
      : key === "mode" ? t(value === "regular" ? "mode.regularAssumed" : `mode.${value}`)
      : key === "confidence" ? confidenceLabel(value)
        : key === "session_id" ? shortId(value) : value;
    const label = fieldLabel(key === "empty" ? value : key);
    return `<span class="filter-chip" title="${escapeHTML(value)}"><span>${escapeHTML(label)} · ${escapeHTML(display)}</span><button class="pressable" type="button" data-remove-filter="${escapeHTML(key)}" aria-label="${escapeHTML(t("dynamic.removeFilter", { label }))}">×</button></span>`;
  }).join("");
  $$('[data-remove-filter]').forEach((button) => button.addEventListener("click", () => {
    delete state.filters[button.dataset.removeFilter];
    resetDataSelections();
    renderFilterChips();
    syncFilterForm();
    loadCurrentView();
  }));
  syncRangeControls();
}

function syncFilterForm() {
  $("#filterForm").removeAttribute("data-reset");
  for (const [key, meta] of Object.entries(FILTER_FIELDS)) {
    const control = $(meta.selector);
    const value = state.filters[key] || "";
    // Drills can target values not yet loaded or outside /dimensions' limit.
    if (value && control.options && ![...control.options].some(option => option.value === value)) {
      control.add(new Option(value, value));
    }
    control.value = value;
  }
  $("#filterDate").max = todayKey();
}

function resetDataSelections() {
  clearTaskAnalysis();
  state.hourlyPointDate = "";
  state.pulseDate = "";
  const filteredDate = state.filters.date || "";
  const parsed = dateFromKey(filteredDate);
  if (filteredDate && !Number.isNaN(parsed.getTime()) && dateKey(parsed) === filteredDate) {
    state.followHourlyDate = false;
    state.hourlyDate = filteredDate;
    state.monthCursor = new Date(parsed.getFullYear(), parsed.getMonth(), 1);
    state.selectedDate = filteredDate;
    state.dailyInitialSelection = false;
    return;
  }
  state.selectedDate = "";
  state.dailyInitialSelection = true;
}

function applyFiltersFromForm() {
  if (!$("#filterForm").reportValidity()) return;
  const filters = $("#filterForm").hasAttribute("data-reset") ? {} : { ...state.filters };
  for (const [key, meta] of Object.entries(FILTER_FIELDS)) {
    const value = $(meta.selector).value;
    if (value) filters[key] = value;
    else delete filters[key];
  }
  if (filters.empty && filters[filters.empty]) delete filters.empty;
  state.filters = filters;
  resetDataSelections();
  renderFilterChips();
  closeDialog($("#filterSheet"));
  loadCurrentView();
}

function clearAllFilters() {
  state.filters = {};
  resetDataSelections();
  syncFilterForm();
  renderFilterChips();
  loadCurrentView();
}

function setLoading(element, label = null) {
  if (label !== null || !element.textContent.trim()) element.textContent = label ?? "—";
  element.classList.add("loading");
}

async function loadOverview({ preserve = false } = {}) {
  const serial = ++state.requestSerial.overview;
  const bounds = rangeBounds(state.overviewRange);
  const custom = state.overviewRange === "custom" && !state.filters.date;
  state.customRangeLoading = custom;
  state.customRangeError = "";
  syncCustomRangeControls();
  $("#overviewSubtitle").textContent = state.filters.date
    ? i18n.formatDate(dateFromKey(state.filters.date), { year: "numeric", month: "long", day: "numeric" })
    : bounds.label;
  if (!preserve) {
    setLoading($("#overviewTotal"), custom ? "—" : null);
    setLoading($("#overviewCost"), custom ? "—" : null);
    if (custom) {
      $("#overviewExactTotal").textContent = "";
      $("#overviewTokenModes").textContent = "";
      $("#overviewTokenBreakdown").textContent = "";
      $("#overviewCostModes").textContent = "";
      $("#costEquation").hidden = true;
      $("#overviewModeBar").hidden = true;
      $("#modeCoverage").hidden = true;
      $("#overviewCostNote").textContent = "";
      $("#overviewCoverage").textContent = t("overview.estimating");
      $("#overviewCoverageBar").style.width = "0%";
      renderPulse([]);
      renderOverviewModels([]);
    }
  }
  loadHourlyUsage({ preserve: preserve || state.hourlyLoaded });
  $("#view-overview").setAttribute("aria-busy", "true");
  const summaryURL = apiURL("/api/v1/summary", bounds);
  const costURL = apiURL("/api/v1/cost-estimate", { ...bounds, bucket: "day", ...(custom ? { fill_days: "0" } : {}) });
  let summaryOnly;
  try {
    // A writer may commit between these two requests. Never present a token
    // total and price from different ledger snapshots. Retry once, not forever.
    for (let attempt = 0; attempt < 2; attempt++) {
      const [tokens, pricing] = await Promise.allSettled([api(summaryURL), api(costURL)]);
      if (serial !== state.requestSerial.overview) return;
      if (tokens.status === "rejected") throw tokens.reason;
      if (pricing.status === "rejected") {
        summaryOnly = tokens.value;
        throw pricing.reason;
      }
      const summary = tokens.value, cost = pricing.value;
      const left = revisions.get(summary);
      const right = revisions.get(cost);
      if (left != null && right != null && left !== right) {
        invalidateDataCache();
        if (attempt) throw new Error(t("details.ledgerMismatch"));
        continue;
      }
      renderOverviewSummary(summary);
      renderOverviewCost(cost);
      return;
    }
  } catch (error) {
    if (serial !== state.requestSerial.overview) return;
    const message = t("dynamic.overviewError", { error: error.message });
    if (custom) state.customRangeError = message;
    else toast(message, true);
    for (const id of ["overviewTotal", "overviewCost"]) {
      const node = $("#" + id);
      node.textContent = "—";
      node.classList.remove("loading");
      node.removeAttribute("title");
    }
    for (const id of ["overviewExactTotal", "overviewTokenModes", "overviewTokenBreakdown", "overviewCostModes", "overviewCostNote"]) {
      $("#" + id).textContent = "";
    }
    $("#costEquation").hidden = $("#overviewModeBar").hidden = $("#modeCoverage").hidden = true;
    $("#overviewCoverage").textContent = t("details.costUnavailable");
    $("#overviewCostNote").removeAttribute("title");
    $("#overviewCoverageBar").style.width = "0";
    renderPulse([]);
    renderOverviewModels([]);
    if (summaryOnly) renderOverviewSummary(summaryOnly);
  } finally {
    if (serial === state.requestSerial.overview) {
      $("#view-overview").removeAttribute("aria-busy");
      state.customRangeLoading = false;
      syncCustomRangeControls();
    }
  }
}

async function loadHourlyUsage({ preserve = false } = {}) {
  const serial = ++state.requestSerial.hourly;
  clearTimeout(hourlyContextTimer);
  state.requestSerial.hourlyContext += 1;
  let windows = hourlyWindow();
  state.hourlyDate = windows.date;
  syncHourlyNavigator(windows);
  const chart = $("#hourlyChart");
  const summary = $(".hourly-summary");
  const context = $("#hourlyContext");
  if (!preserve) {
    setLoading($("#hourlyTotal"));
    $("#hourlyLedger").innerHTML = `<span class="hourly-placeholder">${escapeHTML(t("common.loading"))}</span>`;
    setLoading($("#hourlyCost"));
    $("#hourlyCostNote").textContent = t("hourly.costNote");
    $("#hourlyModels").innerHTML = `<span class="hourly-placeholder">${escapeHTML(t("common.loading"))}</span>`;
    $("#hourlyCostCoverage").textContent = "—";
    $("#hourlyCostCoverageNote").textContent = "—";
    $("#hourlyLine").innerHTML = "";
    $("#hourlyAxis").innerHTML = "";
    $("#hourlyPoints").innerHTML = `<div class="empty-state">${escapeHTML(t("common.loading"))}</div>`;
  } else {
    chart.classList.add("is-updating");
    summary.classList.add("is-updating");
    context.classList.add("is-updating");
  }
  summary.setAttribute("aria-busy", "true");
  $("#trendHourlyPane").setAttribute("aria-busy", "true");
  try {
    const series = await api(apiURL("/api/v1/timeseries", {
      date: windows.date, bucket: "hour", complete_hours: 1
    }));
    if (serial !== state.requestSerial.hourly) return;
    if (series.window) {
      windows = {
        date: series.window.date, chartStart: new Date(series.window.start), chartEnd: new Date(series.window.end),
        completeHours: series.window.complete_hours, boundaries: series.window.boundaries?.map((instant) => new Date(instant))
      };
    }
    state.hourlyWindow = windows;
    syncHourlyNavigator(windows);
    state.hourlyPoints = fillCompleteHours(series.points || [], windows);
    state.hourlyLoaded = true;
    renderHourlyUsage(state.hourlyPoints, windows);
    animateHourlyChart(state.hourlyNavigationDirection);
    state.hourlyNavigationDirection = 0;
    prefetchHourlyNeighbors(windows);
  } catch (error) {
    if (serial === state.requestSerial.hourly) {
      state.hourlyPoints = [];
      renderHourlyUsage([], windows);
      state.hourlyNavigationDirection = 0;
      toast(t("dynamic.hourlyError", { error: error.message }), true);
    }
  } finally {
    if (serial === state.requestSerial.hourly) {
      chart.classList.remove("is-updating");
      summary.classList.remove("is-updating");
      summary.removeAttribute("aria-busy");
      $("#trendHourlyPane").removeAttribute("aria-busy");
    }
  }
}

function syncHourlyNavigator(windows) {
  const picker = $("#hourlyDatePicker");
  picker.value = windows.date;
  picker.max = todayKey();
  syncDatePickerDisplay("hourlyDate", windows.date);
  $("#nextHourDay").disabled = windows.date >= todayKey();
  $("#currentHourDay").disabled = windows.date === todayKey();
  const displayDate = i18n.formatDate(dateFromKey(windows.date), { year: "numeric", month: "long", day: "numeric" });
  $("#hourlyCaption").textContent = t(windows.boundaries ? "hourly.completeIntervals" : "hourly.completeHours", { date: displayDate, count: windows.completeHours });
  $("#hourlyPoints").setAttribute("aria-label", t("hourly.rulerAria", { date: displayDate }));
}

function prefetchHourlyNeighbors(windows) {
  const dates = [dateKey(addDays(windows.date, -1)), dateKey(addDays(windows.date, 1))]
    .filter((value) => value <= todayKey());
  for (const date of dates) {
    api(apiURL("/api/v1/timeseries", {
      date, bucket: "hour", complete_hours: 1
    })).catch(() => {});
  }
}

function animateHourlyChart(direction) {
  const chart = $("#hourlyChart");
  chart.classList.remove("enter-previous", "enter-next", "is-updating");
  if (!direction || reducedMotion()) return;
  chart.classList.add(direction < 0 ? "enter-previous" : "enter-next");
  requestAnimationFrame(() => requestAnimationFrame(() => chart.classList.remove("enter-previous", "enter-next")));
}

function navigateHourlyDate(value, direction = 0) {
  state.followHourlyDate = false;
  const next = normalizeHourlyDate(value);
  if (next === state.hourlyDate && state.hourlyWindow?.date === next && state.hourlyLoaded) {
    syncHourlyNavigator(state.hourlyWindow);
    return;
  }
  state.hourlyNavigationDirection = direction || (next < state.hourlyDate ? -1 : 1);
  state.hourlyDate = next;
  state.hourlyPointDate = "";
  syncHourlyNavigator(hourlyWindow(next));
  loadHourlyUsage({ preserve: state.hourlyLoaded });
}

function tokenMetrics(usage, reasoningLabel = t("usage.reasoning")) {
  const token = (key, label, value) => ({ key, label, text: formatToken(value), title: fullToken(value) });
  const input = Number(usage.input);
  const cached = Number(usage.cached_input);
  const valid = input > 0 && cached >= 0 && cached <= input;
  const hitRate = {
    key: "CacheHitRate",
    label: t("usage.cacheHitRate"),
    text: valid ? i18n.formatNumber(cached / input, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—",
    title: valid ? t("usage.cacheHitRatio", { cached: fullToken(cached), input: fullToken(input) }) : t("usage.cacheHitUnavailable")
  };
  return [
    token("Input", t("usage.input"), usage.input), token("Cached", t("usage.cached"), usage.cached_input), hitRate,
    token("CacheWrite", t("usage.cacheWrite"), usage.cache_write_input), token("Output", t("usage.output"), usage.output),
    token("Reasoning", reasoningLabel, usage.reasoning_output)
  ];
}

function renderHourlySelection(point) {
  $("#viewHourDetails").disabled = !point;
  const totalNode = $("#hourlyTotal");
  if (!point) {
    $("#hourlyModes").innerHTML = "";
    $("#hourlyWindowLabel").textContent = "—";
    totalNode.textContent = "—";
    totalNode.removeAttribute("title");
    totalNode.classList.remove("loading");
    $("#hourlyLedger").innerHTML = `<span class="hourly-placeholder">${escapeHTML(t("dynamic.hourlyEmpty"))}</span>`;
    return;
  }
  const usage = point.usage || emptyUsage();
  const total = usageTotal(usage);
  $("#hourlyModes").innerHTML = modeDetail(point);
  $("#hourlyWindowLabel").textContent = formatHourWindow(point.start, point.end);
  totalNode.textContent = formatToken(total);
  totalNode.title = `${t("overview.total")} · ${fullToken(total)}`;
  totalNode.classList.remove("loading");
  $("#hourlyLedger").innerHTML = tokenMetrics(usage).map(({ key, label, text, title }) =>
    `<span><small>${escapeHTML(label)}</small><strong id="hourly${key}" title="${escapeHTML(title)}">${text}</strong></span>`
  ).join("");
}

function finishHourlyContextUpdate() {
  const context = $("#hourlyContext");
  context.classList.remove("is-updating");
  context.removeAttribute("aria-busy");
}

function renderHourlyContext(report, point) {
  const estimate = report?.summary || {};
  const pointUsage = point?.usage || emptyUsage();
  const hasUsage = usageTotal(pointUsage) > 0 || estimateTokens(estimate) > 0;
  const costNode = $("#hourlyCost");
  costNode.textContent = estimateDisplay(estimate);
  costNode.title = hasUsage ? `${estimateDisplay(estimate)} · ${estimateLabel(estimate)}` : t("hourly.noUsage");
  costNode.classList.remove("loading");
  const reasons = reasonSummary(estimate);
  $("#hourlyCostNote").textContent = `${costModes(estimate)}`;
  $("#hourlyCostNote").title = reasons || costRulesDate(report);

  const models = (report?.models || []).filter((item) => usageTotal(item.usage) > 0);
  const visibleModels = models.slice(0, 3);
  $("#hourlyModels").innerHTML = visibleModels.length ? visibleModels.map((item) => {
    const tokens = usageTotal(item.usage);
    const modelEstimate = item.estimate || {};
    const modelCost = estimateDisplay(modelEstimate);
    return `<span class="hourly-model-chip" title="${escapeHTML(`${item.key} · ${fullToken(tokens)} Token · ${modelCost}`)}"><strong>${escapeHTML(item.key || t("common.unknownModel"))}</strong><small>${escapeHTML(`${formatToken(tokens)} · ${modelCost}`)}</small></span>`;
  }).join("") + (models.length > visibleModels.length ? `<span class="hourly-model-more">${escapeHTML(t("hourly.moreModels", { count: i18n.formatNumber(models.length - visibleModels.length) }))}</span>` : "")
    : `<span class="hourly-placeholder">${escapeHTML(t("hourly.noModels"))}</span>`;

  $("#hourlyCostCoverage").textContent = hasUsage ? formatPercent(estimate.coverage_ratio) : "—";
  $("#hourlyCostCoverageNote").textContent = !hasUsage ? t("hourly.noUsage")
    : Number(estimate.unpriced_tokens || 0) > 0
      ? t("dynamic.unpricedSuffix", { tokens: formatToken(estimate.unpriced_tokens) })
      : t("hourly.catalog", { date: report?.catalog_as_of || "—" });
  finishHourlyContextUpdate();
}

function renderHourlyContextError(error) {
  $("#hourlyCost").textContent = "—";
  $("#hourlyCost").removeAttribute("title");
  $("#hourlyCost").classList.remove("loading");
  $("#hourlyCostNote").textContent = t("dynamic.hourlyContextError", { error: error.message });
  $("#hourlyCostNote").removeAttribute("title");
  $("#hourlyModels").innerHTML = `<span class="hourly-placeholder">—</span>`;
  $("#hourlyCostCoverage").textContent = "—";
  $("#hourlyCostCoverageNote").textContent = "—";
  finishHourlyContextUpdate();
}

function scheduleHourlyContext(point, { immediate = false } = {}) {
  clearTimeout(hourlyContextTimer);
  const serial = ++state.requestSerial.hourlyContext;
  const context = $("#hourlyContext");
  context.classList.add("is-updating");
  context.setAttribute("aria-busy", "true");
  if (!point || usageTotal(point.usage) === 0) {
    renderHourlyContext({ summary: {}, models: [] }, point);
    return;
  }
  const load = async () => {
    try {
      const report = await api(apiURL("/api/v1/cost-estimate", {
        since: point.start.toISOString(),
        until: point.end.toISOString()
      }));
      if (serial !== state.requestSerial.hourlyContext || state.hourlyPointDate !== point.date) return;
      renderHourlyContext(report, point);
    } catch (error) {
      if (serial !== state.requestSerial.hourlyContext || state.hourlyPointDate !== point.date) return;
      renderHourlyContextError(error);
      toast(t("dynamic.hourlyContextError", { error: error.message }), true);
    }
  };
  if (immediate) void load();
  else hourlyContextTimer = setTimeout(() => { void load(); }, 110);
}

function renderHourlyUsage(points, windows) {
  syncHourlyNavigator(windows);
  renderHourlyLine(points);
  $("#trendHourlyPane").title = t("hourly.updated", { time: localTime(new Date().toISOString()) });
}

function renderHourlyLine(points) {
  const line = $("#hourlyLine");
  const pointLayer = $("#hourlyPoints");
  const axis = $("#hourlyAxis");
  cancelAnimationFrame(pointLayer.hourlyScrubFrame || 0);
  const selectedWindow = state.hourlyWindow || hourlyWindow(state.hourlyDate);
  const displayDate = i18n.formatDate(dateFromKey(selectedWindow.date), { year: "numeric", month: "long", day: "numeric" });
  pointLayer.setAttribute("aria-label", t("hourly.rulerAria", { date: displayDate }));
  if (!points.length) {
    line.innerHTML = "";
    axis.innerHTML = "";
    pointLayer.onpointermove = null;
    pointLayer.innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.hourlyEmpty"))}</div>`;
    renderHourlySelection(null);
    scheduleHourlyContext(null, { immediate: true });
    return;
  }
  const plot = { left: 28, right: 972, top: 16, bottom: 142 };
  const max = Math.max(...points.map((point) => usageTotal(point.usage)), 1);
  const coordinates = points.map((point, index) => {
    const x = plot.left + (plot.right - plot.left) * (points.length === 1 ? .5 : index / (points.length - 1));
    const total = usageTotal(point.usage);
    const y = total ? plot.bottom - (plot.bottom - plot.top) * total / max : plot.bottom;
    return { point, index, total, x, y };
  });
  const fastPolyline = coordinates.map(({point,x}) => `${x.toFixed(2)},${(plot.bottom-(plot.bottom-plot.top)*usageTotal(modesFor(point).fast)/max).toFixed(2)}`).join(" ");
  const polyline = coordinates.map(({ x, y }) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
  const area = `M ${coordinates[0].x.toFixed(2)} ${plot.bottom} L ${polyline.replaceAll(",", " ")} L ${coordinates.at(-1).x.toFixed(2)} ${plot.bottom} Z`;
  line.innerHTML = `<path class="hour-line-area" d="${area}"></path><polyline class="hour-line-path" points="${polyline}"></polyline><polyline class="hour-line-fast" points="${fastPolyline}"></polyline><line class="hour-selection-guide" id="hourSelectionGuide" x1="0" x2="0" y1="${plot.top}" y2="${plot.bottom}"></line>`;

  const availableDates = new Set(points.map((point) => point.date));
  if (!state.hourlyPointDate || !availableDates.has(state.hourlyPointDate)) state.hourlyPointDate = points.at(-1).date;
  pointLayer.innerHTML = coordinates.map(({ point, index, total, x, y }) => {
    const windowLabel = formatHourWindow(point.start, point.end);
    const selected = point.date === state.hourlyPointDate;
    return `<button class="hour-point pressable ${selected ? "selected" : ""} ${total ? "" : "zero"}" type="button" data-hour-point="${index}" style="left:${(x / 10).toFixed(3)}%;top:${y.toFixed(2)}px" aria-pressed="${selected}" tabindex="${selected ? "0" : "-1"}" aria-label="${escapeHTML(`${t("hourly.barAria", { time: windowLabel, tokens: fullToken(total) })} / ${modeText(point)}`)}" title="${escapeHTML(`${t("hourly.barAria", { time: windowLabel, tokens: fullToken(total) })} / ${modeText(point)}`)}"></button>`;
  }).join("");
  axis.innerHTML = coordinates.filter(({ index }) => index % 3 === 0 || index === points.length - 1).map(({ point, index, x }) => {
    const clock = formatClock(point.start);
    const edge = index === 0 ? "edge-start" : index === points.length - 1 ? "edge-end" : "";
    return `<time class="${edge}" datetime="${escapeHTML(point.date)}" style="--label-x:${(x / 10).toFixed(3)}%">${escapeHTML(clock)}</time>`;
  }).join("");

  const selectPoint = (index, { immediateContext = false } = {}) => {
    const selectedPoint = points[index];
    if (!selectedPoint) return;
    state.hourlyPointDate = selectedPoint.date;
    $$('[data-hour-point]', pointLayer).forEach((button) => {
      const selected = Number(button.dataset.hourPoint) === index;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-pressed", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    const guide = $("#hourSelectionGuide");
    guide?.setAttribute("x1", coordinates[index].x.toFixed(2));
    guide?.setAttribute("x2", coordinates[index].x.toFixed(2));
    renderHourlySelection(selectedPoint);
    scheduleHourlyContext(selectedPoint, { immediate: immediateContext });
  };
  $$('[data-hour-point]', pointLayer).forEach((button) => {
    const index = Number(button.dataset.hourPoint);
    button.addEventListener("mouseenter", () => selectPoint(index));
    button.addEventListener("focus", () => selectPoint(index, { immediateContext: true }));
    button.addEventListener("click", () => selectPoint(index, { immediateContext: true }));
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? points.length - 1 : Math.max(0, Math.min(points.length - 1, index + (event.key === "ArrowRight" ? 1 : -1)));
      $(`[data-hour-point="${next}"]`, pointLayer)?.focus();
    });
  });
  let scrubIndex = -1;
  pointLayer.onpointermove = (event) => {
    if (event.pointerType && event.pointerType !== "mouse" && event.pointerType !== "pen") return;
    const rect = pointLayer.getBoundingClientRect();
    if (!rect.width) return;
    const localX = (event.clientX - rect.left) / rect.width * 1000;
    const next = coordinates.reduce((best, coordinate, index) => Math.abs(coordinate.x - localX) < Math.abs(coordinates[best].x - localX) ? index : best, 0);
    if (next === scrubIndex) return;
    scrubIndex = next;
    cancelAnimationFrame(pointLayer.hourlyScrubFrame || 0);
    pointLayer.hourlyScrubFrame = requestAnimationFrame(() => selectPoint(next));
  };
  selectPoint(Math.max(0, points.findIndex((point) => point.date === state.hourlyPointDate)), { immediateContext: true });
  requestAnimationFrame(() => {
    const selected = $('[data-hour-point].selected', pointLayer);
    const scroller = $(".hourly-chart-scroll");
    if (selected && selected.offsetLeft + selected.offsetWidth > scroller.clientWidth + scroller.scrollLeft) {
      scroller.scrollTo({ left: selected.offsetLeft - scroller.clientWidth + selected.offsetWidth + 12, behavior: reducedMotion() ? "auto" : "smooth" });
    }
  });
}

function switchTrendView(next) {
  if (!["hourly", "daily"].includes(next)) return;
  $$('[data-trend-view]').forEach((button) => {
    const selected = button.dataset.trendView === next;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
  });
  $("#trendHourlyPane").hidden = next !== "hourly";
  $("#trendDailyPane").hidden = next !== "daily";
  if (next === "hourly" && state.hourlyPoints.length) renderHourlyLine(state.hourlyPoints);
  if (next === "daily" && state.pulsePoints.length) renderPulse(state.pulsePoints);
}

function renderOverviewSummary(summary) {
  const total = usageTotal(summary.usage);
  const totalNode = $("#overviewTotal");
  totalNode.textContent = formatToken(total);
  totalNode.title = `${t("overview.total")} · ${fullToken(total)}`;
  $("#overviewExactTotal").textContent = t("range.exactTotal", { tokens: fullToken(total) });
  totalNode.classList.remove("loading");
  const usage = summary.usage || emptyUsage();
  $("#overviewTokenModes").innerHTML = modeDetail(summary);
  const { regular, fast, unknown: unknownUsage } = modesFor(summary);
  const unknown = usageTotal(unknownUsage);
  $("#overviewModeBar").hidden = !total;
  const parts = [Math.max(0, usageTotal(regular) - unknown), usageTotal(fast), unknown];
  $$("#overviewModeBar i").forEach((part, index) => {
    part.style.width = total ? `${parts[index] / total * 100}%` : "0";
  });
  $("#modeCoverage").hidden = !total;
  const share = total ? (total - unknown) / total : 0;
  $("#modeCoverageLabel").textContent = t("mode.coverage", { share: formatPercent(share) });
  const filterUnknown = $("#overviewUnknown");
  filterUnknown.hidden = !unknown || state.filters.mode === "unknown";
  filterUnknown.textContent = t("mode.showUnknown");
  filterUnknown.title = t("mode.unknownNote", { tokens: fullToken(unknown) });
  $("#overviewTokenBreakdown").innerHTML = tokenMetrics(usage).map(({ key, label, text, title }) =>
    `<span>${escapeHTML(label)}<b id="overview${key}" title="${escapeHTML(title)}">${text}</b></span>`
  ).join("");
  state.dataQualityNotes = [];
  renderQualityBanner();
}

function renderOverviewCost(cost) {
  const estimate = cost.summary || {};
  const costNode = $("#overviewCost");
  costNode.classList.toggle("unpriced", !estimate.priced_tokens && estimateTokens(estimate) > 0);
  $("#overviewCostModes").textContent = costModes(estimate);
  // Missing speed multipliers can leave a base estimate with no weighted
  // component. Only show an additive decomposition with identical coverage.
  const base = Number(estimate.standard_base_usd);
  const premium = Number(estimate.fast_surcharge_usd);
  const comparable = Number(estimate.priced_tokens) > 0 && !Number(estimate.unpriced_tokens)
    && Math.abs(base + premium - Number(estimate.usd)) < 1e-8;
  $("#costEquation").hidden = !comparable;
  if (comparable) {
    $("#overviewBase").textContent = formatUSD(base);
    $("#overviewPremium").textContent = formatUSD(premium);
  }
  costNode.textContent = estimateDisplay(estimate);
  costNode.classList.remove("loading");
  const partial = Number(estimate.priced_tokens) > 0 && Number(estimate.unpriced_tokens) > 0;
  $("#overviewCoverage").textContent = (partial ? t("cost.partial") + " · " : "") + estimateLabel(estimate);
  $("#overviewCoverageBar").style.width = `${Math.max(0, Math.min(100, Number(estimate.coverage_ratio || 0) * 100))}%`;
  const reasons = reasonSummary(estimate);
  $("#overviewCostNote").textContent = costRulesDate(cost);
  $("#overviewCostNote").title = reasons;
  renderPulse(cost.points || []);
  renderOverviewModels(cost.models || []);
}

function renderPulse(allPoints) {
  state.pulsePoints = allPoints;
  let points = allPoints;
  const limited = points.length > 90;
  if (limited) points = points.slice(-90);
  const caption = $("#pulseCaption");
  if (caption) caption.textContent = limited ? t("dynamic.pulseLimited")
    : state.overviewRange === "custom" && !state.filters.date ? t("range.pulseCaption") : t("pulse.caption");
  const belt = $("#pulseBelt");
  if (!points.length) {
    belt.style.minWidth = "100%";
    belt.innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.pulseEmpty"))}</div>`;
    renderPulseInspector(null);
    return;
  }
  const max = Math.max(...points.map((point) => usageTotal(point.usage)), 1);
  const availableDates = new Set(points.map((point) => point.date));
  if (!state.pulseDate || !availableDates.has(state.pulseDate)) {
    state.pulseDate = [...points].reverse().find((point) => usageTotal(point.usage) > 0)?.date || points.at(-1).date;
  }
  belt.style.minWidth = points.length > 18 ? `${points.length * 38}px` : "100%";
  belt.innerHTML = points.map((point) => {
    const total = usageTotal(point.usage);
    const selected = point.date === state.pulseDate;
    const date = dateFromKey(point.date);
    const label = t("dynamic.dayAria", { date: i18n.formatDate(date, { month: "long", day: "numeric" }), tokens: fullToken(total), estimate: estimateLabel(point.estimate) });
    return `<button class="pulse-day pressable ${selected ? "selected" : ""} ${total ? "" : "zero"}" type="button" role="option" data-pulse-date="${point.date}" aria-selected="${selected}" tabindex="${selected ? "0" : "-1"}" aria-label="${escapeHTML(`${label} / ${modeText(point)}`)}"><span class="pulse-bar-space"><i class="pulse-bar" style="--pulse-height:${Math.max(2,usageTotal(point.usage)/max*118)}px"></i><i class="pulse-fast-bar" style="--pulse-height:${usageTotal(modesFor(point).fast)/max*118}px"></i></span><time datetime="${point.date}">${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}</time></button>`;
  }).join("");
  const selectPoint = (date) => {
    state.pulseDate = date;
    $$('[data-pulse-date]', belt).forEach((button) => {
      const selected = button.dataset.pulseDate === date;
      button.classList.toggle("selected", selected);
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    renderPulseInspector(points.find((point) => point.date === date));
  };
  $$('[data-pulse-date]', belt).forEach((button) => {
    button.addEventListener("click", () => selectPoint(button.dataset.pulseDate));
    button.addEventListener("focus", () => selectPoint(button.dataset.pulseDate));
    button.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const buttons = $$('[data-pulse-date]', belt);
      const current = buttons.indexOf(button);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : Math.max(0, Math.min(buttons.length - 1, current + (event.key === "ArrowRight" ? 1 : -1)));
      buttons[next].focus();
    });
  });
  renderPulseInspector(points.find((point) => point.date === state.pulseDate));
  requestAnimationFrame(() => {
    const selected = $('[data-pulse-date].selected', belt);
    const scroller = $("#pulseScroll");
    if (selected && selected.offsetLeft + selected.offsetWidth > scroller.clientWidth) {
      scroller.scrollTo({ left: selected.offsetLeft - scroller.clientWidth + selected.offsetWidth + 8, behavior: reducedMotion() ? "auto" : "smooth" });
    }
  });
}

function renderPulseInspector(point) {
  $("#viewPulseDetails").disabled = !point;
  if (!point) {
    for (const selector of ["#pulseDate", "#pulseTotal", "#pulseIO", "#pulseCost"]) $(selector).textContent = "—";
    return;
  }
  const date = dateFromKey(point.date);
  $("#pulseDate").textContent = i18n.formatDate(date, { month: "long", day: "numeric", weekday: "short" });
  $("#pulseTotal").textContent = formatToken(usageTotal(point.usage));
  $("#pulseTotal").title = modeText(point);
  $("#pulseIO").textContent = formatToken(usageTotal(modesFor(point).fast));
  $("#pulseCost").textContent = `${estimateDisplay(point.estimate)} · ${formatPercent(point.estimate?.coverage_ratio || 0)}`;
}

function renderOverviewModels(models) {
  $("#modelCount").textContent = models.length ? t("common.models", { count: i18n.formatNumber(models.length) }) : t("dynamic.noModelData");
  const container = $("#overviewModels");
  if (!models.length) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.noModelsRange"))}</div>`;
    return;
  }
  const visible = models.slice(0, 6);
  const max = Math.max(...visible.map((item) => usageTotal(item.usage)), 1);
  container.innerHTML = visible.map((item) => {
    const total = usageTotal(item.usage);
    const cost = estimateDisplay(item.estimate);
    const coverage = estimateTokens(item.estimate) ? formatPercent(item.estimate.coverage_ratio) : t("dynamic.unpriced");
    return `<div class="rank-row"><span class="rank-name" title="${escapeHTML(item.key)}">${escapeHTML(item.key)}</span><span class="rank-signal" aria-hidden="true"><i style="width:${Math.max(1, total / max * 100)}%"></i></span><span class="rank-value" title="${fullToken(total)} Token">${formatToken(usageTotal(item.usage))}<small class="mode-fast">${acceleratedText(item)}</small><small>${cost} · ${coverage}</small></span></div>`;
  }).join("");
}

async function loadDaily({ preserve = false } = {}) {
  const serial = ++state.requestSerial.daily;
  state.monthCursor ||= accountingMonth();
  const bounds = monthBounds();
  $("#monthLabel").textContent = i18n.formatDate(state.monthCursor, { year: "numeric", month: "long" });
  syncDailyNavigator();
  if (!preserve) {
    state.monthReport = null;
    $("#monthSummary").textContent = "";
    $(".day-detail").hidden = true;
    $("#calendarGrid").innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.monthLoading"))}</div>`;
  }
  $("#view-daily").setAttribute("aria-busy", "true");
  try {
    const report = await api(apiURL("/api/v1/cost-estimate", { ...bounds, bucket: "day" }));
    if (serial !== state.requestSerial.daily) return;
    const nonzero = (report.points || []).filter((point) => usageTotal(point.usage) > 0);
    if (state.dailyInitialSelection && !nonzero.length) {
      // Finding the latest active day only needs the lightweight token series;
      // an all-history cost estimate would unnecessarily price every event.
      const history = await api(apiURL("/api/v1/timeseries", { bucket: "day" }));
      if (serial !== state.requestSerial.daily) return;
      const latestPoint = [...(history.points || [])].reverse().find((point) => usageTotal(point.usage) > 0);
      const latest = latestPoint ? { date: latestPoint.date || dateKey(new Date(latestPoint.time)) } : null;
      state.dailyInitialSelection = false;
      if (latest && !latest.date.startsWith(bounds.since.slice(0, 7))) {
        const latestDate = dateFromKey(latest.date);
        state.monthCursor = new Date(latestDate.getFullYear(), latestDate.getMonth(), 1);
        state.selectedDate = latest.date;
        await loadDaily();
        return;
      }
    }
    state.dailyInitialSelection = false;
    state.monthReport = report;
    chooseDailySelection(report.points || []);
    syncDailyNavigator();
    renderCalendar(report);
    $(".day-detail").hidden = !state.selectedDate;
    if (state.selectedDate) loadDailySelection(state.selectedDate);
  } catch (error) {
    if (serial !== state.requestSerial.daily) return;
    const message = t("dynamic.dailyError", { error: error.message });
    $("#monthSummary").textContent = "";
    $(".day-detail").hidden = true;
    $("#calendarGrid").innerHTML = `<div class="empty-state">${escapeHTML(message)}</div>`;
    state.monthReport = null;
    toast(message, true);
  } finally {
    if (serial === state.requestSerial.daily) $("#view-daily").removeAttribute("aria-busy");
  }
}

function chooseDailySelection(points) {
  const selected = state.selectedDate && dateFromKey(state.selectedDate);
  if (selected && !Number.isNaN(selected.getTime())
    && selected.getFullYear() === state.monthCursor.getFullYear()
    && selected.getMonth() === state.monthCursor.getMonth()) return;
  const today = points.find((point) => point.date === todayKey());
  if (today && usageTotal(today.usage) > 0) {
    state.selectedDate = today.date;
    return;
  }
  state.selectedDate = [...points].reverse().find((point) => usageTotal(point.usage) > 0)?.date || today?.date || points[0]?.date || "";
}

function syncDailyNavigator() {
  const picker = $("#dailyDatePicker");
  const fallback = dateKey(state.monthCursor);
  picker.value = state.selectedDate || fallback;
  picker.max = todayKey();
  syncDatePickerDisplay("dailyDate", picker.value);
  const currentMonth = accountingMonth();
  $("#nextMonth").disabled = state.monthCursor >= currentMonth;
  $("#currentDay").disabled = state.selectedDate === todayKey();
}

function syncDatePickerDisplay(prefix, value) {
  const date = dateFromKey(value);
  if (!value || Number.isNaN(date.getTime()) || dateKey(date) !== value) return;
  $(`#${prefix}Year`).textContent = i18n.formatDate(date, { year: "numeric" });
  $(`#${prefix}Label`).textContent = i18n.formatDate(date, { month: "short", day: "numeric" });
}

function enableNativeDatePicker(picker) {
  const open = () => {
    try { picker.showPicker?.(); } catch {}
  };
  picker.addEventListener("click", open);
  picker.addEventListener("keydown", (event) => {
    if (!["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    open();
  });
}

function navigateDailyDate(value) {
  const parsed = dateFromKey(value);
  if (!value || Number.isNaN(parsed.getTime()) || dateKey(parsed) !== value || value > todayKey()) {
    syncDailyNavigator();
    return;
  }
  if (state.filters.date && state.filters.date !== value) {
    clearDailyDateFilter();
    state.monthReport = null;
  }
  const sameMonth = parsed.getFullYear() === state.monthCursor.getFullYear() && parsed.getMonth() === state.monthCursor.getMonth();
  state.dailyInitialSelection = false;
  if (sameMonth && state.monthReport) {
    selectCalendarDate(value);
    syncDailyNavigator();
    return;
  }
  state.monthCursor = new Date(parsed.getFullYear(), parsed.getMonth(), 1);
  state.selectedDate = value;
  loadDaily();
}

// Tiny calendar cells need a four-character magnitude, with the full value
// retained in the accessible label and the selected day inspector.
function smallDayAmount(value) {
  for (const [scale, unit] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
    if (value >= scale * .9995) {
      const n = value / scale;
      return n.toFixed(n < 9.95 ? 1 : 0) + unit;
    }
  }
  return fullToken(value);
}

function renderCalendar(report) {
  const points = report.points || [];
  const byDate = new Map(points.map((point) => [point.date, point]));
  const max = Math.max(...points.map((point) => usageTotal(point.usage)), 1);
  const first = new Date(state.monthCursor.getFullYear(), state.monthCursor.getMonth(), 1);
  const today = todayKey();
  const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const leading = (first.getDay() + 6) % 7;
  const cells = [];
  for (let index = 0; index < leading; index++) cells.push(`<span class="calendar-blank" aria-hidden="true"></span>`);
  for (let day = 1; day <= daysInMonth; day++) {
    const date = dateKey(new Date(first.getFullYear(), first.getMonth(), day));
    const point = byDate.get(date) || { date, usage: emptyUsage(), estimate: {} };
    const total = usageTotal(point.usage);
    const strength = total ? Math.max(5, total / max * 100) : 0;
    const selected = date === state.selectedDate;
    const hasCost = Number(point.estimate?.priced_tokens || 0) > 0;
    const aria = t("dynamic.calendarDayAria", { day: i18n.formatNumber(day), tokens: fullToken(total), estimate: estimateLabel(point.estimate) });
    cells.push(`<button class="calendar-day pressable ${selected ? "selected" : ""} ${date === today ? "today" : ""} ${total ? "" : "zero"}" type="button" role="gridcell" data-calendar-date="${date}" aria-selected="${selected}" tabindex="${selected ? "0" : "-1"}" aria-label="${escapeHTML(`${aria} / ${modeText(point)}`)}"><span class="day-number">${i18n.formatNumber(day)}</span>${hasCost ? '<i class="cost-marker" aria-hidden="true"></i>' : ""}<span class="day-usage" aria-hidden="true"><i style="--day-strength:${strength}%"></i></span><span class="day-amount"><span>${formatToken(total)}</span><span>${smallDayAmount(total)}</span></span><small class="day-fast-amount">${usageTotal(modesFor(point).ultrafast) ? t("mode.accelerated") : "Fast"} ${formatToken(usageTotal(modesFor(point).fast))}</small></button>`);
  }
  while (cells.length % 7) cells.push(`<span class="calendar-blank" aria-hidden="true"></span>`);
  const grid = $("#calendarGrid");
  grid.innerHTML = cells.join("");
  const monthlyTokens = usageTotal(report.summary?.usage) || points.reduce((sum, point) => sum + usageTotal(point.usage), 0);
  $("#monthSummary").textContent = `${modeText({usage: {total: monthlyTokens}, modes: report.modes})} / ${estimateDisplay(report.summary)}`;
  $$('[data-calendar-date]', grid).forEach((button) => {
    button.addEventListener("click", () => selectCalendarDate(button.dataset.calendarDate));
    button.addEventListener("focus", () => selectCalendarDate(button.dataset.calendarDate));
    button.addEventListener("keydown", calendarKeydown);
  });
}

function calendarKeydown(event) {
  const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
  if (!(event.key in offsets) && event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  const buttons = $$('[data-calendar-date]', $("#calendarGrid"));
  let targetDate;
  if (event.key === "Home") targetDate = buttons[0]?.dataset.calendarDate;
  else if (event.key === "End") targetDate = buttons.at(-1)?.dataset.calendarDate;
  else targetDate = dateKey(addDays(event.currentTarget.dataset.calendarDate, offsets[event.key]));
  const target = buttons.find((button) => button.dataset.calendarDate === targetDate);
  target?.focus();
}

function clearDailyDateFilter() {
  if (!state.filters.date) return;
  delete state.filters.date;
  renderFilterChips();
  syncFilterForm();
}

function selectCalendarDate(date) {
  if (date && state.filters.date && date !== state.filters.date) {
    clearDailyDateFilter();
    state.selectedDate = date;
    loadDaily();
    return;
  }
  if (!date || date === state.selectedDate) {
    syncDailyNavigator();
    return;
  }
  state.selectedDate = date;
  syncDailyNavigator();
  $$('[data-calendar-date]').forEach((button) => {
    const selected = button.dataset.calendarDate === date;
    button.classList.toggle("selected", selected);
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
  });
  const point = state.monthReport?.points?.find((item) => item.date === date);
  renderDayDetail(point || { date, usage: emptyUsage(), estimate: {} }, null);
  loadDailySelection(date);
}

async function loadDailySelection(date) {
  const serial = ++state.requestSerial.day;
  const point = state.monthReport?.points?.find((item) => item.date === date) || { date, usage: emptyUsage(), estimate: {} };
  renderDayDetail(point, null, true);
  try {
    const report = await api(apiURL("/api/v1/cost-estimate", { since: date, until: dateKey(addDays(date, 1)), bucket: "day" }));
    if (serial !== state.requestSerial.day || date !== state.selectedDate) return;
    renderDayDetail(report.points?.find((item) => item.date === date) || point, report);
  } catch (error) {
    if (serial !== state.requestSerial.day || date !== state.selectedDate) return;
    const message = t("dynamic.selectedError", { error: error.message });
    $("#dayModels").innerHTML = `<div class="empty-state">${escapeHTML(message)}</div>`;
    toast(message, true);
  }
}

function renderDayDetail(point, report, loadingModels = false) {
  const date = dateFromKey(point.date);
  const usage = point.usage || emptyUsage();
  const total = usageTotal(usage);
  const estimate = point.estimate || {};
  const title = i18n.formatDate(date, { month: "long", day: "numeric", weekday: "long" });
  $("#selectedDateTitle").textContent = title;
  $("#selectedDateTitle").dataset.loadedDate = report ? point.date : "";
  $("#selectedDayStatus").textContent = total ? t("dynamic.hasUsage") : t("dynamic.zeroUsage");
  $("#dayTotal").textContent = formatToken(total);
  $("#dayModes").innerHTML = modeDetail(point);
  $("#dayTotal").title = `${fullToken(total)} Token`;
  const regular = Math.max(0, Number(usage.input || 0) - Number(usage.cached_input || 0) - Number(usage.cache_write_input || 0));
  const parts = [
    ["regular", regular, t("usage.regularInput")], ["cached", usage.cached_input, t("usage.cachedInput")],
    ["write", usage.cache_write_input, t("usage.cacheWrite")], ["output", usage.output, t("usage.output")]
  ];
  $("#dayComposition").innerHTML = total ? parts.filter(([, value]) => Number(value || 0) > 0).map(([className, value, label]) => `<i class="${className}" style="width:${Number(value) / total * 100}%" title="${escapeHTML(label)} ${fullToken(value)}"></i>`).join("") : "";
  $("#dayLedger").innerHTML = tokenMetrics(usage, t("usage.reasoningInOutput")).map(({ key, label, text, title }) =>
    `<div><dt>${escapeHTML(label)}</dt><dd id="day${key}" title="${escapeHTML(title)}">${text}</dd></div>`
  ).join("");
  $("#dayCost").textContent = estimateDisplay(estimate);
  $("#dayCost").title = costModes(estimate);
  $("#dayCoverage").textContent = [estimateLabel(estimate), costModes(estimate)].filter(Boolean).join(" · ");
  if (loadingModels) {
    $("#dayModels").innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.modelsLoading"))}</div>`;
    $("#dayModelCount").textContent = "";
    return;
  }
  const models = report?.models || [];
  $("#dayModelCount").textContent = models.length ? t("common.modelShort", { count: i18n.formatNumber(models.length) }) : "";
  $("#dayModels").innerHTML = models.length ? models.map((item) => `<div class="mini-model-row"><span title="${escapeHTML(item.key)}">${escapeHTML(item.key)}</span><strong title="${fullToken(usageTotal(item.usage))}">${formatToken(usageTotal(item.usage))}<small class="mode-fast">${acceleratedText(item)}</small></strong></div>`).join("") : `<div class="empty-state">${escapeHTML(t("dynamic.noModelsDay"))}</div>`;
}

async function loadBreakdown({ preserve = false } = {}) {
  const serial = ++state.requestSerial.breakdown;
  const bounds = rangeBounds(state.detailRange);
  const dimension = state.detailDimension;
  $("#breakdownTitle").textContent = t("dynamic.breakdownBy", { dimension: dimensionLabel(dimension) });
  if (!preserve) $("#detailBreakdown").innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.breakdownLoading", { dimension: dimensionLabel(dimension) }))}</div>`;
  $("#breakdownPanel").setAttribute("aria-busy", "true");
  try {
    const breakdown = await api(apiURL("/api/v1/breakdown", { ...bounds, dimension, limit: 100, q: state.sessionSearch }));
    if (serial !== state.requestSerial.breakdown) return;
    renderBreakdown(breakdown, dimension);
  } catch (error) {
    if (serial !== state.requestSerial.breakdown) return;
    const message = t("dynamic.breakdownError", { error: error.message });
    $("#breakdownMeta").textContent = "";
    $("#breakdownMeta").removeAttribute("title");
    $("#detailBreakdown").innerHTML = `<div class="empty-state">${escapeHTML(message)}</div>`;
    toast(message, true);
  } finally {
    if (serial === state.requestSerial.breakdown) $("#breakdownPanel").removeAttribute("aria-busy");
  }
}

async function loadSessions({ preserve = false, retry = true } = {}) {
  const serial = ++state.requestSerial.sessions;
  const estimateSerial = ++state.requestSerial.estimates;
  const bounds = rangeBounds(state.detailRange);
  const tree = state.sessionView === "tree";
  const size = SESSION_PAGE_SIZE[state.sessionView];
  const query = { ...bounds, compact: 1, q: state.sessionSearch };
  const key = JSON.stringify([query, state.filters, state.sessionView]);
  if (key !== state.sessionQueryKey) {
    state.sessionQueryKey = key;
    state.sessionOffset = 0;
  }
  const offset = state.sessionOffset;
  // An extra row tells us if another page exists, without an unbounded COUNT.
  // Request estimates with the same key to reuse the server-side row cache.
  const page = { ...query, limit: tree ? size : size + 1, offset };
  const rowsURL = tree ? apiURL("/api/v1/session-tree", page)
    : apiURL("/api/v1/sessions", { ...page, include_estimate: 0 });
  const estimatesURL = apiURL("/api/v1/session-estimates", page);
  if (!preserve) $("#sessionRows").innerHTML = `<div class="empty-state">${escapeHTML(t("details.sessionsLoading"))}</div>`;
  $("#sessionsPanel").setAttribute("aria-busy", "true");
  $("#treePrevious").disabled = true;
  $("#treeNext").disabled = true;
  try {
    const sessions = await api(rowsURL);
    if (serial !== state.requestSerial.sessions) return;
    const rows = sessions.items || [];
    if (!rows.length && offset > 0) {
      state.sessionOffset = 0;
      return loadSessions();
    }
    const items = tree ? rows : rows.slice(0, size);
    state.treeItems = items;
    renderSessions(items, { estimatesPending: !tree && items.length > 0 });
    const rootCount = Number(sessions.root_count || 0);
    const hasNext = tree ? offset + size < rootCount : rows.length > size;
    $("#treePagination").hidden = !tree && !offset && !hasNext;
    $("#treeScope").hidden = !tree;
    $("#treePrevious").disabled = !offset;
    $("#treeNext").disabled = !hasNext;
    const first = items.length ? offset + 1 : 0;
    const last = tree ? Math.min(rootCount, offset + size) : offset + items.length;
    const position = t("details.page", { start: fullToken(first), end: fullToken(last) });
    $("#treeCount").textContent = tree
      ? [items.length && position, t("tree.roots", {count: fullToken(rootCount)})].filter(Boolean).join(" · ")
      : position;
    if (!tree && items.length) loadSessionEstimates(estimatesURL, serial, estimateSerial, sessions.data_revision, retry);
  } catch (error) {
    if (serial !== state.requestSerial.sessions) return;
    $("#treePrevious").disabled = !offset;
    const message = t("dynamic.sessionsError", { error: error.message });
    if (!preserve) $("#sessionRows").innerHTML = `<div class="empty-state">${escapeHTML(message)}</div>`;
    toast(message, true);
  } finally {
    if (serial === state.requestSerial.sessions) $("#sessionsPanel").removeAttribute("aria-busy");
  }
}

async function loadSessionEstimates(url, sessionSerial, estimateSerial, revision, retry) {
  try {
    const payload = await api(url);
    if (sessionSerial !== state.requestSerial.sessions || estimateSerial !== state.requestSerial.estimates) return;
    if (revision != null && payload.data_revision != null && revision !== payload.data_revision) {
      invalidateDataCache();
      if (retry) return loadSessions({ preserve: true, retry: false });
      markSessionEstimatesUnavailable();
      toast(t("details.ledgerMismatch"), true);
      return;
    }
    patchSessionEstimates(payload.items || []);
  } catch (error) {
    if (sessionSerial !== state.requestSerial.sessions || estimateSerial !== state.requestSerial.estimates) return;
    markSessionEstimatesUnavailable();
    toast(t("dynamic.sessionEstimateError", { error: error.message }), true);
  }
}

async function loadDetails({ preserve = false, breakdown = true, sessions = true } = {}) {
  const bounds = rangeBounds(state.detailRange);
  const scope = [state.filters.date || bounds.label, measurementTimezone];
  if (state.sessionSearch) scope.push(t("details.filtered", {term: state.sessionSearch}));
  $("#detailScope").textContent = scope.join(" · ");
  const tasks = [];
  if (breakdown) tasks.push(loadBreakdown({ preserve }));
  if (sessions) tasks.push(loadSessions({ preserve }));
  await Promise.all(tasks);
}

function renderBreakdown(breakdown, dimension) {
  const items = breakdown.items || [];
  const container = $("#detailBreakdown");
  const subtotal = items.reduce((sum, item) => sum + usageTotal(item.usage), 0);
  const remaining = Math.max(0, Number(breakdown.total_groups || items.length) - items.length);
  const total = Number(breakdown.total_tokens ?? subtotal);
  const metaKey = remaining ? "details.searchResult" : "dynamic.breakdownMeta";
  $("#breakdownMeta").textContent = items.length
    ? t(metaKey, { count: i18n.formatNumber(items.length), tokens: formatToken(total) })
    : t("common.noData");
  $("#breakdownMeta").title = `${fullToken(total)} Token`;
  if (!items.length) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(t("dynamic.breakdownEmpty", { dimension: dimensionLabel(dimension) }))}</div>`;
    return;
  }
  const max = Math.max(...items.map((item) => usageTotal(item.usage)), 1);
  const canFilter = dimension !== "thread";
  container.innerHTML = items.map((item) => {
    const totalTokens = usageTotal(item.usage);
    const label = item.key || t("details.missing");
    const active = item.key ? state.filters[dimension] === item.key : state.filters.empty === dimension;
    const title = active
      ? t("dynamic.drillCancelTitle", { dimension: dimensionLabel(dimension) })
      : t("dynamic.drillTitle", { dimension: dimensionLabel(dimension) });
    const aria = active
      ? t("dynamic.drillCancelAria", { value: label })
      : t("dynamic.drillAria", { value: label });
    return `<div class="breakdown-row"><span class="breakdown-name" title="${escapeHTML(label)}">${escapeHTML(label)}</span><span class="breakdown-track" aria-hidden="true"><i style="width:${Math.max(1, totalTokens / max * 100)}%"></i></span><span class="breakdown-value" title="${fullToken(totalTokens)} Token">${formatToken(usageTotal(item.usage))}<small class="mode-fast">${acceleratedText(item)}</small></span>${canFilter ? `<button class="breakdown-filter pressable ${active ? "active" : ""}" type="button" data-drill-value="${escapeHTML(item.key)}" title="${escapeHTML(title)}" aria-label="${escapeHTML(aria)}" aria-pressed="${active}">${active ? "×" : "＋"}</button>` : "<span></span>"}</div>`;
  }).join("");
  if (remaining) {
    const other = Math.max(0, total - subtotal);
    container.insertAdjacentHTML("beforeend", `<div class="group-remainder"><span>${t("details.others")} (${fullToken(remaining)})</span><strong>${fullToken(other)} Token</strong></div>`);
  }
  $$('[data-drill-value]', container).forEach((button) => button.addEventListener("click", () => {
    const value = button.dataset.drillValue;
    const selected = button.getAttribute("aria-pressed") === "true";
    delete state.filters[dimension];
    if (state.filters.empty === dimension) delete state.filters.empty;
    if (!selected) {
      if (value) state.filters[dimension] = value;
      else state.filters.empty = dimension;
    }
    renderFilterChips();
    syncFilterForm();
    resetDataSelections();
    loadDetails();
  }));
}

function sessionEstimatePresentation(estimate = {}) {
  const pricedTokens = Number(estimate.priced_tokens || 0);
  const cost = estimateDisplay(estimate);
  const partialCoverage = pricedTokens > 0 && Number(estimate.coverage_ratio || 0) < 1
    ? formatPercent(estimate.coverage_ratio) : "";
  const title = [estimateLabel(estimate), costModes(estimate), reasonSummary(estimate)].filter(Boolean).join(" · ");
  return { cost, partialCoverage, title };
}

function renderSessionEstimate(cell, estimate) {
  const presentation = sessionEstimatePresentation(estimate);
  cell.classList.remove("pending", "unavailable");
  cell.removeAttribute("aria-busy");
  cell.title = presentation.title;
  cell.innerHTML = `<small class="session-mobile-label">API</small><strong>${escapeHTML(presentation.cost)}</strong>${presentation.partialCoverage ? `<small>${escapeHTML(presentation.partialCoverage)}</small>` : ""}`;
}

function patchSessionEstimates(items) {
  const rows = new Map($$('[data-session-id]', $("#sessionRows")).map((row) => [row.dataset.sessionId, row]));
  const received = new Set();
  for (const item of items) {
    const row = rows.get(item.session_id);
    if (!row) continue;
    const cell = $('[data-session-cost]', row);
    if (cell) {
      received.add(item.session_id);
      renderSessionEstimate(cell, item.estimate || {});
    }
  }
  for (const [sessionID, row] of rows) {
    if (received.has(sessionID)) continue;
    const cell = $('[data-session-cost].pending', row);
    if (cell) renderSessionEstimateUnavailable(cell);
  }
}

function renderSessionEstimateUnavailable(cell) {
  cell.classList.remove("pending");
  cell.classList.add("unavailable");
  cell.removeAttribute("aria-busy");
  cell.title = t("details.costUnavailable");
  cell.innerHTML = `<small class="session-mobile-label">API</small><strong>${escapeHTML(t("details.costUnavailable"))}</strong>`;
}

function markSessionEstimatesUnavailable() {
  $$('[data-session-cost].pending', $("#sessionRows")).forEach(renderSessionEstimateUnavailable);
}

function renderSessions(items, { estimatesPending = false } = {}) {
  const container = $("#sessionRows");
  if (!items.length) {
    const key = state.sessionSearch ? "dynamic.sessionsSearchEmpty" : "dynamic.sessionsEmpty";
    container.innerHTML = `<div class="empty-state">${escapeHTML(t(key))}</div>`;
    return;
  }
  const tree = state.sessionView === "tree";
  if (tree) {
    let collapsedDepth = Infinity;
    items = items.filter((item) => {
      if (item.depth > collapsedDepth) return false;
      collapsedDepth = state.treeCollapsed.has(item.session_id) ? item.depth : Infinity;
      return true;
    });
  }
  container.innerHTML = items.map((item) => {
    const presentation = sessionEstimatePresentation(item.estimate || {});
    const models = (item.models?.length ? item.models : [item.model]).map(name => name || t("common.unknownModel"));
    const model = models.length > 1
      ? t("details.mixed", {name: models[0], count: models.length, more: models.length - 1})
      : models[0];
    const subtree = tree && item.children && item.subtree_estimate
      ? sessionEstimatePresentation(item.subtree_estimate) : null;
    const subtotal = subtree
      ? `<small class="tree-subtotal tree-cost" title="${escapeHTML(subtree.title)}">${t("tree.subtotal")} ${escapeHTML(subtree.cost)}${subtree.partialCoverage ? " · " + subtree.partialCoverage : ""}</small>` : "";
    const active = state.filters.session_id === item.session_id;
    const costCell = estimatesPending
      ? `<div class="session-metric session-cost pending" data-session-cost aria-busy="true"><small class="session-mobile-label">API</small><strong>${escapeHTML(t("details.costPending"))}</strong></div>`
      : `<div class="session-metric session-cost" data-session-cost title="${escapeHTML(presentation.title)}"><small class="session-mobile-label">API</small><strong>${escapeHTML(presentation.cost)}</strong>${presentation.partialCoverage ? `<small>${escapeHTML(presentation.partialCoverage)}</small>` : ""}${subtotal}</div>`;
    return `<article class="session-row ${tree ? "task-tree-row" : ""}" style="--task-depth:${Math.min(item.depth||0,6)}" data-session-id="${escapeHTML(item.session_id)}">
    <div class="session-cell task-name">${tree && item.children ? `<button type="button" class="tree-toggle pressable" data-tree-toggle="${escapeHTML(item.session_id)}" aria-expanded="${!state.treeCollapsed.has(item.session_id)}" aria-label="${escapeHTML(t("tree.toggle", {title:item.title || item.session_id}))}">${state.treeCollapsed.has(item.session_id) ? "＋" : "−"}</button>` : ""}<strong title="${escapeHTML(item.title || item.session_id)}">${escapeHTML(item.title || t("dynamic.untitledThread"))}</strong><small title="${escapeHTML(item.session_id)}">${escapeHTML(shortId(item.session_id))}</small>${tree ? `<small class="tree-note">${escapeHTML(item.context_only ? t("tree.context") : t("tree.own"))}${item.relationship_status ? ` · ${escapeHTML(t(`tree.${item.relationship_status}`))}` : ""}${item.forked_from_id ? ` · ${escapeHTML(t("tree.fork", {id:shortId(item.forked_from_id)}))}` : ""}</small>` : ""}</div>
    <div class="session-cell"><span title="${escapeHTML(item.project_path || t("common.notRecorded"))}">${escapeHTML(shortPath(item.project_path))}</span><small title="${escapeHTML(item.project_path || "")}">${escapeHTML(item.project_path || t("common.notRecorded"))}</small></div>
    <div class="session-cell"><strong title="${escapeHTML(models.join(" · "))}">${escapeHTML(model)}</strong><span>${escapeHTML(item.source || t("common.unknownSource"))}</span></div>
    <div class="session-cell"><span class="agent-badge">${escapeHTML(item.agent_type || "main")}</span><span class="confidence-badge ${escapeHTML(item.confidence)}">${escapeHTML(confidenceLabel(item.confidence))}</span></div>
    <div class="session-metric session-token" title="${fullToken(usageTotal(item.usage))} Token"><small class="session-mobile-label">${t("mode.totalTokens")}</small><strong>${formatToken(usageTotal(item.usage))}</strong><div class="mode-row-detail">${modeDetail(item,true)}</div>${tree && item.children ? `<small class="tree-subtotal" title="${fullToken(usageTotal(item.subtree_usage))}">${escapeHTML(t("tree.subtotal"))} ${formatToken(usageTotal(item.subtree_usage))}</small>` : ""}</div>
    ${costCell}
    <div class="session-cell"><span>${escapeHTML(localTime(item.last_usage))}</span></div>
    <div class="session-actions">
      <button class="analyze-task pressable" type="button" data-analyze-task="${escapeHTML(item.session_id)}" aria-label="${escapeHTML(t("drill.taskAria", {task: item.title || item.session_id}))}">${t("drill.task")}</button>
      <button class="session-filter pressable ${active ? "active" : ""}" type="button" data-session-filter="${escapeHTML(item.session_id)}" aria-pressed="${active}">${escapeHTML(t(active ? "details.cancelSessionFilter" : "details.onlySession"))}</button>
    </div>
  </article>`;
  }).join("");
  $$('[data-analyze-task]', container).forEach(button => button.addEventListener("click", () => {
    openTaskAnalysis(button.dataset.analyzeTask);
    switchView("analytics");
    $("#tab-analytics").focus({ preventScroll: true });
  }));
  $$('[data-tree-toggle]', container).forEach(button => button.addEventListener("click", () => {const id=button.dataset.treeToggle;if(state.treeCollapsed.has(id)) state.treeCollapsed.delete(id);else state.treeCollapsed.add(id);renderSessions(state.treeItems);const toggle=$$('[data-tree-toggle]',container).find(b=>b.dataset.treeToggle===id);toggle?.focus();}));
  $$('[data-session-filter]', container).forEach((button) => button.addEventListener("click", () => {
    if (state.filters.session_id === button.dataset.sessionFilter) delete state.filters.session_id;
    else state.filters.session_id = button.dataset.sessionFilter;
    renderFilterChips();
    syncFilterForm();
    resetDataSelections();
    loadDetails();
  }));
}

function applySessionSearch() {
  clearTimeout(sessionSearchTimer);
  const value = $("#sessionSearch").value.trim();
  $("#sessionSearchClear").classList.toggle("hidden", !value);
  if (value === state.sessionSearch) return;
  state.sessionSearch = value;
  if (state.view === "details") loadDetails();
}

async function loadCurrentView(options = {}) {
  if (state.view === "analytics") return loadAnalytics(options);
  if (state.view === "daily") return loadDaily(options);
  if (state.view === "details") return loadDetails(options);
  return loadOverview(options);
}

function switchView(next) {
  if (!next || next === state.view) return;
  const currentPanel = $(`[data-view-panel="${state.view}"]`);
  const nextPanel = $(`[data-view-panel="${next}"]`);
  const preserve = Boolean(state.viewVisited[next]);
  state.view = next;
  syncRangeControls();
  window.scrollTo({ top: 0, behavior: "instant" });
  $$('.nav-tab').forEach((tab) => {
    const selected = tab.dataset.view === next;
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  history.replaceState(null, "", `#${next}`);
  currentPanel.hidden = true;
  currentPanel.classList.remove("active", "entering");
  nextPanel.hidden = false;
  nextPanel.classList.add("active", "entering");
  state.viewVisited[next] = true;
  loadCurrentView({ preserve });
  requestAnimationFrame(() => setTimeout(() => nextPanel.classList.remove("entering"), reducedMotion() ? 0 : 140));
}

function openDialog(dialog) {
  if (dialog.open) return;
  dialog.showModal();
  requestAnimationFrame(() => dialog.classList.add("is-open"));
}

function closeDialog(dialog) {
  if (!dialog?.open || dialog.classList.contains("is-closing")) return;
  dialog.classList.remove("is-open");
  dialog.classList.add("is-closing");
  setTimeout(() => {
    dialog.close();
    dialog.classList.remove("is-closing");
  }, reducedMotion() ? 0 : 200);
}

async function loadWarnings() {
  const container = $("#warningList");
  container.innerHTML = `<div class="empty-state">${escapeHTML(t("common.loading"))}</div>`;
  try {
    const payload = await api("/api/v1/warnings?limit=200");
    const items = payload.items || [];
    container.innerHTML = items.length ? items.map((item) => {
      const occurrences = Number(item.occurrences || 1);
      const firstSeen = item.first_seen || item.created_at;
      const period = occurrences > 1 ? t("warning.firstSeenMany", { time: localTime(firstSeen), count: fullToken(occurrences) }) : t("warning.firstSeen");
      const key = `warning.${item.kind}`;
      const label = t(key) === key ? item.kind : t(key);
      const fileState = ["blocked","history"].includes(item.file_state) ? item.file_state : "";
      const filename = (item.path || "").split(/[\\/]/).pop().replace(/[\da-f]{8}-[\da-f-]{22}([\da-f]{6})/ig, "…$1");
      const fileInfo = fileState ? `<p class="warning-file">${escapeHTML(t("warning." + fileState))} · ${escapeHTML(filename)}</p>` : "";
      return `<article class="warning-row${fileState === "history" ? " informational" : ""}"><time>${escapeHTML(t("warning.recent", { time: localTime(item.created_at) }))}<small>${escapeHTML(period)}</small></time><code title="${escapeHTML(item.kind)}">${escapeHTML(label)}</code>${fileInfo}<details><summary>${escapeHTML(t("warning.raw"))}</summary><p>${escapeHTML(item.detail)}</p>${item.path ? `<p>${escapeHTML(item.path)}</p>` : ""}</details></article>`;
    }).join("") : `<div class="empty-state">${escapeHTML(t("warning.none"))}</div>`;
  } catch (error) {
    container.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

function setExportLinks() {
  const query = { ...currentBounds() };
  const canChooseDay = state.view === "daily" && state.selectedDate && !state.filters.date;
  $("#exportDayChoice").hidden = !canChooseDay;
  if (canChooseDay && $("#exportDay").checked) {
    query.since = state.selectedDate;
    query.until = dateKey(addDays(state.selectedDate, 1));
  }
  if (state.view === "details" && state.sessionSearch) query.q = state.sessionSearch;
  $("#exportRange").textContent = state.filters.date ||
    (query.since && query.until ? spanLabel(query.since, query.until) : rangeLabel("all"));
  const scope = [t("export.allRows", {zone: measurementTimezone})];
  if (query.q) scope.push(t("details.filtered", {term: query.q}));
  if (state.view === "analytics") {
    if (analysisState.task) {
      query.task = analysisState.task;
      scope.push(t("export.selectedTask", { id: query.task }));
    } else {
      scope.push(t("export.analysisScope"));
    }
  }
  $("#exportContext").textContent = scope.join(" · ");
  const csvPath = apiURL("/api/v1/export", { ...query, format: "csv" });
  const jsonPath = apiURL("/api/v1/export", { ...query, format: "json" });
  $("#exportCsv").href = window.CodexUsageDemo?.createExportURL?.("csv", csvPath) || csvPath;
  $("#exportJson").href = window.CodexUsageDemo?.createExportURL?.("json", jsonPath) || jsonPath;
}

async function openPricingDialog() {
  const serial = ++state.requestSerial.pricing;
  openDialog($("#pricingDialog"));
  // Saving replaces every override. Lock the form until the current set is loaded.
  state.pricing = null;
  $("#savePricing").disabled = $("#addOverride").disabled = $("#newOverrideModel").disabled = true;
  $("#pricingMeta").textContent = t("pricing.loading");
  $("#pricingCatalog").replaceChildren();
  $("#pricingOverrideList").innerHTML = `<div class="empty-state">${escapeHTML(t("pricing.loading"))}</div>`;
  try {
    const payload = await api("/api/v1/pricing");
    if (serial !== state.requestSerial.pricing) return;
    if (!Array.isArray(payload?.catalog) || !payload.overrides || typeof payload.overrides !== "object" || Array.isArray(payload.overrides)) {
      throw new Error(t("details.costUnavailable"));
    }
    state.pricing = payload;
    renderPricing(payload);
    $("#savePricing").disabled = $("#addOverride").disabled = $("#newOverrideModel").disabled = false;
  } catch (error) {
    if (serial !== state.requestSerial.pricing) return;
    $("#pricingMeta").textContent = t("details.costUnavailable");
    $("#pricingOverrideList").innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`;
  }
}

function renderPricing(payload) {
  const unpriced = payload.unpriced_models || [];
  $("#pricingMeta").textContent = t("pricing.meta", { currency: payload.currency, date: payload.catalog_as_of, count: i18n.formatNumber(unpriced.length) });
  $("#catalogSearch").value = "";
  renderCatalog(payload.catalog || []);
  const overrides = payload.overrides || {};
  const models = new Set([...unpriced.map((item) => item.key), ...Object.keys(overrides)]);
  const observed = new Map(unpriced.map((item) => [item.key, usageTotal(item.usage)]));
  const list = $("#pricingOverrideList");
  list.innerHTML = "";
  for (const model of models) {
    if (!model) {
      const tokens = observed.get(model) || 0;
      list.insertAdjacentHTML("beforeend", `<article class="override-card"><div class="override-card-head"><div><strong>${escapeHTML(t("pricing.unknownName"))}</strong><small>${escapeHTML(t("pricing.observed", { tokens: fullToken(tokens) }))}</small></div></div><p class="override-hint">${escapeHTML(t("pricing.unknownHint"))}</p></article>`);
      continue;
    }
    appendOverrideCard(model, Object.hasOwn(overrides, model) ? overrides[model] : null, observed.get(model));
  }
  if (!list.children.length) list.innerHTML = `<div class="empty-state">${escapeHTML(t("pricing.empty"))}</div>`;
}

function renderCatalog(catalog, query = "") {
  const term = query.trim().toLowerCase();
  const models = catalog.filter(entry =>
    [entry.model, entry.display_name, ...(entry.aliases || [])].some(name => name.toLowerCase().includes(term)));
  const fields = ["input", "cached_input", "cache_write_input", "output"];
  const rates = entry => fields.map(field =>
    `<span>${escapeHTML(entry[field + "_usd_per_million"] || "—")}</span>`).join("");
  const factor = value => value ? `×${i18n.formatNumber(value)}` : "—";
  const html = models.map(entry => {
    const name = escapeHTML(entry.display_name);
    const model = entry.source?.startsWith("https://")
      ? `<a href="${escapeHTML(entry.source)}" target="_blank" rel="noreferrer">${name}</a>`
      : `<span>${name}</span>`;
    const long = entry.long_context;
    const tier = long
      ? `<div class="catalog-tier"><small>${t("pricing.longContext", { limit: fullToken(long.above_input_tokens) })}</small>${rates(long)}</div>` : "";
    return `<article class="catalog-model">
      <div class="catalog-row">${model}${rates(entry)}</div>
      ${tier}
      <div class="catalog-speed"><code>${escapeHTML(entry.model)}</code>
        <b>Fast ${factor(entry.fast_multiplier)}</b><b>Ultrafast ${factor(entry.ultrafast_multiplier)}</b>
      </div></article>`;
  });
  const header = ["pricing.catalogModel", "usage.input", "usage.cached", "usage.cacheWrite", "usage.output"]
    .map(key => `<span>${escapeHTML(t(key))}</span>`).join("");
  $("#pricingCatalog").innerHTML = models.length
    ? `<div class="catalog-row header">${header}</div>` + html.join("")
    : `<div class="empty-state">${t("common.noData")}</div>`;
}

function appendOverrideCard(model, override = null, observedTokens = null) {
  const list = $("#pricingOverrideList");
  if ($('.empty-state', list)) list.innerHTML = "";
  if ($$('[data-pricing-model]', list).some((card) => card.dataset.pricingModel.toLowerCase() === model.toLowerCase())) {
    toast(t("pricing.duplicate"), true);
    return;
  }
  const mode = override?.alias_of ? "alias" : override ? "custom" : "unpriced";
  const aliasOptions = (state.pricing?.catalog || []).map((entry) => `<option value="${escapeHTML(entry.model)}" ${override?.alias_of === entry.model ? "selected" : ""}>${escapeHTML(entry.display_name)}</option>`).join("");
  const card = document.createElement("article");
  card.className = "override-card";
  card.dataset.pricingModel = model;
  card.innerHTML = `<div class="override-card-head"><div><strong>${escapeHTML(model)}</strong><small>${observedTokens == null ? escapeHTML(t("pricing.localCustom")) : escapeHTML(t("pricing.observed", { tokens: fullToken(observedTokens) }))}</small></div><button class="remove-override pressable" type="button">${escapeHTML(t("action.remove"))}</button></div>
    <div class="override-mode">
      <label>${escapeHTML(t("pricing.mode"))}<select data-rate-mode><option value="unpriced" ${mode === "unpriced" ? "selected" : ""}>${escapeHTML(t(model.toLowerCase() === "codex-auto-review" ? "pricing.defaultZero" : "pricing.keepUnpriced"))}</option><option value="alias" ${mode === "alias" ? "selected" : ""}>${escapeHTML(t("pricing.alias"))}</option><option value="custom" ${mode === "custom" ? "selected" : ""}>${escapeHTML(t("pricing.custom"))}</option></select></label>
      <label class="alias-field">${escapeHTML(t("pricing.publicModel"))}<select data-alias><option value="">${escapeHTML(t("pricing.chooseModel"))}</option>${aliasOptions}</select></label>
      <div class="custom-rate-grid">
        <label>Input<input data-rate="input_usd_per_million" inputmode="decimal" value="${escapeHTML(override?.input_usd_per_million || "")}" placeholder="USD / 1M"></label>
        <label>Cached<input data-rate="cached_input_usd_per_million" inputmode="decimal" value="${escapeHTML(override?.cached_input_usd_per_million || "")}" placeholder="USD / 1M"></label>
        <label>Cache Write<input data-rate="cache_write_input_usd_per_million" inputmode="decimal" value="${escapeHTML(override?.cache_write_input_usd_per_million || "")}" placeholder="USD / 1M"></label>
        <label>Output<input data-rate="output_usd_per_million" inputmode="decimal" value="${escapeHTML(override?.output_usd_per_million || "")}" placeholder="USD / 1M"></label>
      </div>
      <p class="override-hint">${escapeHTML(t("pricing.rateHint"))}</p>
    </div>`;
  list.appendChild(card);
  const updateMode = () => {
    const value = $('[data-rate-mode]', card).value;
    $('.alias-field', card).classList.toggle("hidden", value !== "alias");
    $('.custom-rate-grid', card).classList.toggle("hidden", value !== "custom");
    $('.override-hint', card).classList.toggle("hidden", value === "unpriced");
  };
  $('[data-rate-mode]', card).addEventListener("change", updateMode);
  $('.remove-override', card).addEventListener("click", () => card.remove());
  updateMode();
}

function collectPricingOverrides() {
  const overrides = Object.create(null);
  const decimal = /^\d+(?:\.\d{1,3})?$/;
  for (const card of $$('[data-pricing-model]', $("#pricingOverrideList"))) {
    const model = card.dataset.pricingModel.trim();
    const mode = $('[data-rate-mode]', card).value;
    if (mode === "unpriced") continue;
    if (mode === "alias") {
      const alias = $('[data-alias]', card).value;
      if (!alias) throw new Error(t("pricing.aliasMissing", { model }));
      overrides[model] = { alias_of: alias };
      continue;
    }
    const value = {};
    for (const input of $$('[data-rate]', card)) {
      const rate = input.value.trim();
      if (rate) value[input.dataset.rate] = rate;
    }
    for (const key of ["input_usd_per_million", "cached_input_usd_per_million", "cache_write_input_usd_per_million", "output_usd_per_million"]) {
      if (!value[key]) throw new Error(t("pricing.rateMissing", { model, rate: key.replace("_usd_per_million", "") }));
    }
    for (const rate of Object.values(value)) if (!decimal.test(rate)) throw new Error(t("pricing.rateInvalid", { model }));
    overrides[model] = value;
  }
  return overrides;
}

async function savePricing() {
  let overrides;
  try { overrides = collectPricingOverrides(); } catch (error) { toast(error.message, true); return; }
  const button = $("#savePricing");
  button.disabled = true;
  try {
    state.pricing = await api("/api/v1/pricing/overrides", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ overrides })
    });
    invalidateDataCache();
    toast(t("pricing.saved"));
    closeDialog($("#pricingDialog"));
    await loadCurrentView();
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function setupDialogBehavior() {
  $$('dialog').forEach((dialog) => {
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); closeDialog(dialog); });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog && !dialog.classList.contains("sheet-dialog")) closeDialog(dialog);
    });
    $$('[data-close]', dialog).forEach((button) => button.addEventListener("click", () => closeDialog(dialog)));
  });
}

function setupPressFeedback() {
  let pressed = null;
  document.addEventListener("pointerdown", (event) => {
    const target = event.target.closest(".pressable");
    if (!target || target.disabled) return;
    pressed?.classList.remove("is-pressed");
    pressed = target;
    pressed.classList.add("is-pressed");
  }, { passive: true });
  const clear = () => { pressed?.classList.remove("is-pressed"); pressed = null; };
  window.addEventListener("pointerup", clear, { passive: true });
  window.addEventListener("pointercancel", clear, { passive: true });
}

function tablistKeydown(event, tabs, activate) {
  if (!tabs.includes(event.target)) return;
  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const current = Math.max(0, tabs.indexOf(event.target));
  const next = event.key === "Home" ? 0
    : event.key === "End" ? tabs.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next].focus();
  activate(tabs[next]);
}

function setupEvents() {
  $$("[data-session-view]").forEach(button => button.addEventListener("click", () => {
    if (button.dataset.sessionView === state.sessionView) return;
    state.sessionView = button.dataset.sessionView;
    $$("[data-session-view]").forEach(item => {
      item.classList.toggle("selected", item === button);
      item.setAttribute("aria-pressed", String(item === button));
    });
    loadSessions();
  }));
  for (const [id, direction] of [["#treePrevious", -1], ["#treeNext", 1]]) {
    $(id).addEventListener("click", () => {
      state.sessionOffset = Math.max(0, state.sessionOffset + direction * SESSION_PAGE_SIZE[state.sessionView]);
      loadSessions();
    });
  }
  $("#viewRangeDetails").addEventListener("click", () => openDetailRange(state.overviewRange));
  $("#viewHourDetails").addEventListener("click", () => {
    const point = state.hourlyPoints.find(p => p.date === state.hourlyPointDate);
    if (point) openDetailRange("selection", { since: point.start.toISOString(), until: point.end.toISOString() });
  });
  $("#viewDayDetails").addEventListener("click", () => {
    if (!state.selectedDate) return;
    state.filters.date = state.selectedDate;
    openDetailRange(state.overviewRange);
  });
  $("#viewPulseDetails").addEventListener("click", () => {
    if (!state.pulseDate) return;
    if (state.overviewRange === "custom" && !state.filters.date) {
      const { since, until } = state.customRange;
      const start = state.pulseDate + "T00:00";
      const end = dateKey(addDays(state.pulseDate, 1)) + "T00:00";
      openDetailRange("selection", { since: since > start ? since : start, until: until < end ? until : end });
    } else {
      state.filters.date = state.pulseDate;
      openDetailRange(state.overviewRange);
    }
  });
  setupPressFeedback();
  setupDialogBehavior();
  const navigate = (button) => {
    const next = button.dataset.view;
    if (next === "analytics") {
      clearTaskAnalysis();
      if (state.view === "overview") state.detailRange = state.overviewRange;
      if (state.view === next) return loadCurrentView();
    }
    switchView(next);
  };
  $$('.nav-tab').forEach(button => button.addEventListener("click", () => navigate(button)));
  $(".primary-nav").addEventListener("keydown", (event) => tablistKeydown(event, $$('.nav-tab'), navigate));
  $("#brandButton").addEventListener("click", () => switchView("overview"));
  $$('[data-trend-view]').forEach((button) => button.addEventListener("click", () => switchTrendView(button.dataset.trendView)));
  $("#usageTrendPanel").querySelector('[role="tablist"]').addEventListener("keydown", (event) => tablistKeydown(event, $$('[data-trend-view]'), (button) => switchTrendView(button.dataset.trendView)));
  $("#previousHourDay").addEventListener("click", () => navigateHourlyDate(dateKey(addDays(state.hourlyDate, -1)), -1));
  $("#nextHourDay").addEventListener("click", () => navigateHourlyDate(dateKey(addDays(state.hourlyDate, 1)), 1));
  $("#currentHourDay").addEventListener("click", () => navigateHourlyDate(todayKey(), 1));
  $("#hourlyDatePicker").addEventListener("change", (event) => navigateHourlyDate(event.target.value));
  enableNativeDatePicker($("#hourlyDatePicker"));
  $$('[data-overview-range]').forEach((button) => button.addEventListener("click", () => {
    state.overviewRange = button.dataset.overviewRange;
    state.detailRange = state.overviewRange;
    if (state.overviewRange === "custom") openCustomRange();
    delete state.filters.date;
    resetDataSelections();
    renderFilterChips();
    syncFilterForm();
    loadOverview();
  }));
  $("#customRangeForm").addEventListener("submit", queryCustomRange);
  $("#customRangeForm").addEventListener("input", () => {
    state.customRangeError = "";
    syncCustomRangeControls();
  });
  $("#rangeNow").addEventListener("click", () => {
    $("#rangeEnd").value = measuredMinute(new Date());
    state.customRangeError = "";
    syncCustomRangeControls();
  });
  $$('[data-detail-range]').forEach((button) => button.addEventListener("click", () => {
    state.detailRange = button.dataset.detailRange;
    delete state.filters.date;
    resetDataSelections();
    renderFilterChips();
    syncFilterForm();
    loadDetails();
  }));
  $("#detailDatePicker").addEventListener("change", (event) => {
    const value = event.target.value;
    const parsed = dateFromKey(value);
    if (value && (Number.isNaN(parsed.getTime()) || dateKey(parsed) !== value || value > todayKey())) {
      syncRangeControls();
      return;
    }
    if (value) state.filters.date = value;
    else delete state.filters.date;
    resetDataSelections();
    renderFilterChips();
    syncFilterForm();
    loadDetails();
  });
  enableNativeDatePicker($("#detailDatePicker"));
  $$('[data-dimension]').forEach((button) => button.addEventListener("click", () => {
    state.detailDimension = button.dataset.dimension;
    $$('[data-dimension]').forEach((item) => {
      const selected = item === button;
      item.classList.toggle("selected", selected);
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
    });
    loadBreakdown();
  }));
  $(".dimension-tabs").addEventListener("keydown", (event) => tablistKeydown(event, $$('[data-dimension]'), (button) => button.click()));
  $("#previousMonth").addEventListener("click", () => {
    clearDailyDateFilter();
    state.monthCursor = new Date(state.monthCursor.getFullYear(), state.monthCursor.getMonth() - 1, 1);
    state.selectedDate = "";
    loadDaily();
  });
  $("#nextMonth").addEventListener("click", () => {
    clearDailyDateFilter();
    state.monthCursor = new Date(state.monthCursor.getFullYear(), state.monthCursor.getMonth() + 1, 1);
    state.selectedDate = "";
    loadDaily();
  });
  $("#dailyDatePicker").addEventListener("change", (event) => navigateDailyDate(event.target.value));
  enableNativeDatePicker($("#dailyDatePicker"));
  $("#currentDay").addEventListener("click", () => navigateDailyDate(todayKey()));
  $("#filterButton").addEventListener("click", () => {
    syncFilterForm();
    openDialog($("#filterSheet"));
    loadFilterOptions();
  });
  $("#applyFilters").addEventListener("click", applyFiltersFromForm);
  $("#filterForm").addEventListener("submit", (event) => { event.preventDefault(); applyFiltersFromForm(); });
  $("#resetFilters").addEventListener("click", () => {
    $("#filterForm").setAttribute("data-reset", "");
    for (const meta of Object.values(FILTER_FIELDS)) $(meta.selector).value = "";
  });
  $("#clearFilters").addEventListener("click", clearAllFilters);
  $("#sessionSearch").addEventListener("input", () => {
    const value = $("#sessionSearch").value;
    $("#sessionSearchClear").classList.toggle("hidden", !value);
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = setTimeout(applySessionSearch, 250);
  });
  $("#sessionSearch").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applySessionSearch();
    }
  });
  $("#sessionSearch").addEventListener("search", applySessionSearch);
  $("#sessionSearchClear").addEventListener("click", () => {
    $("#sessionSearch").value = "";
    applySessionSearch();
    $("#sessionSearch").focus();
  });
  $("#settingsButton").addEventListener("click", () => { syncSettingsForm(); openDialog($("#settingsDialog")); });
  $("#settingsForm").addEventListener("change", (event) => {
    const input = event.target.closest('[data-setting]');
    if (!input?.checked) return;
    if (input.dataset.setting === "locale") {
      i18n.setLocale(input.value);
      return;
    }
    updateDisplayPreference(input.dataset.setting, input.value);
  });
  $("#resetSettings").addEventListener("click", resetDisplayPreferences);
  $("#warningButton").addEventListener("click", () => { openDialog($("#warningsDialog")); loadWarnings(); });
  $("#pricingButton").addEventListener("click", openPricingDialog);
  $("#addOverride").addEventListener("click", () => {
    const input = $("#newOverrideModel");
    const model = input.value.trim().toLowerCase();
    if (!model) { toast(t("pricing.modelRequired"), true); return; }
    appendOverrideCard(model);
    input.value = "";
  });
  $("#newOverrideModel").addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); $("#addOverride").click(); }
  });
  $("#catalogSearch").addEventListener("input", event => renderCatalog(state.pricing?.catalog || [], event.target.value));
  $("#savePricing").addEventListener("click", savePricing);
  $("#exportButton").addEventListener("click", () => {
    if (state.view === "details") applySessionSearch();
    $("#exportDay").checked = false;
    setExportLinks();
    openDialog($("#exportDialog"));
  });
  $("#exportDay").addEventListener("change", setExportLinks);
  $("#retryConnection").addEventListener("click", () => {
    $("#retryConnection").disabled = true;
    pollStatus();
  });
  const runScan = async (rebuild = false) => {
    const button = $("#scanButton");
    const rebuildButton = $("#confirmRebuild");
    button.disabled = true;
    rebuildButton.disabled = true;
    $(".scan-icon").classList.add("spin");
    try {
      const refreshFilterOptions = Boolean(state.filterOptions);
      const result = await api("/api/v1/rescan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rebuild })
      });
      invalidateDataCache();
      state.filterOptions = null;
      toast(t("scan.complete", { inserted: i18n.formatNumber(result.events_inserted || 0), duplicates: i18n.formatNumber(result.duplicates || 0) }));
      await loadStatus();
      await Promise.all([refreshFilterOptions ? loadFilterOptions({ force: true }) : Promise.resolve(), loadCurrentView()]);
    } catch (error) {
      if (!rebuild && error.payload?.rebuild_required) {
        $("#rebuildDetail").textContent = error.payload.detail || error.message;
        openDialog($("#rebuildDialog"));
        if (error.payload.result) {
          invalidateDataCache();
          state.filterOptions = null;
          await loadStatus().catch(() => {});
          await loadCurrentView();
        }
      } else {
        toast(error.message, true);
      }
    } finally {
      button.disabled = state.disconnected || Boolean(state.status?.scanning);
      rebuildButton.disabled = false;
      $(".scan-icon").classList.remove("spin");
    }
  };
  $("#scanButton").addEventListener("click", () => runScan(false));
  $("#confirmRebuild").addEventListener("click", async () => {
    closeDialog($("#rebuildDialog"));
    await runScan(true);
  });
  $("#themeButton").addEventListener("click", () => {
    const dark = displayPreferences.theme === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : displayPreferences.theme === "dark";
    const next = dark ? "light" : "dark";
    updateDisplayPreference("theme", next);
  });
  $("#localeButton").addEventListener("click", () => {
    i18n.setLocale(i18n.getLocale() === "en" ? "zh-CN" : "en");
  });
  window.addEventListener("codex-usage-locale-change", async () => {
    syncSettingsForm();
    renderFilterOptions();
    renderFilterChips();
    try {
      await Promise.all([loadStatus(), loadCurrentView({ preserve: false })]);
    } catch (error) {
      toast(error.message, true);
    }
  });
}

function scheduleStatusPoll(delay = document.visibilityState === "visible" ? VISIBLE_STATUS_POLL_MS : HIDDEN_STATUS_POLL_MS) {
  clearTimeout(statusPollTimer);
  statusPollTimer = setTimeout(pollStatus, delay);
}

async function pollStatus() {
  if (statusPollRunning) return scheduleStatusPoll();
  statusPollRunning = true;
  try {
    const changed = await loadStatus();
    if (changed && document.visibilityState !== "visible") state.pendingDataRefresh = true;
    if (document.visibilityState === "visible" && (changed || state.pendingDataRefresh)) {
      state.pendingDataRefresh = false;
      await loadCurrentView({ preserve: true });
    }
  } catch (error) {
    // A failed status read already displayed the persistent reconnect banner.
    if (!state.disconnected) toast(error.message, true);
  } finally {
    statusPollRunning = false;
    $("#retryConnection").disabled = false;
    scheduleStatusPoll();
  }
}

function startStatusPolling() {
  document.addEventListener("visibilitychange", () => {
    scheduleStatusPoll(document.visibilityState === "visible" ? 0 : HIDDEN_STATUS_POLL_MS);
  });
  scheduleStatusPoll();
}

async function boot() {
  applyDisplayPreferences();
  i18n.applyStatic();
  if (window.CODEX_USAGE_DEMO || window.CodexUsageDemo) $("#demoBanner").classList.remove("hidden");
  setupEvents();
  renderFilterChips();
  const requestedView = location.hash.slice(1);
  if (["daily", "details", "analytics"].includes(requestedView)) {
    const initial = state.view;
    state.view = requestedView;
    state.viewVisited[requestedView] = true;
    $(`[data-view-panel="${initial}"]`).hidden = true;
    $(`[data-view-panel="${requestedView}"]`).hidden = false;
    $$('.nav-tab').forEach((tab) => {
      const selected = tab.dataset.view === requestedView;
      tab.classList.toggle("active", selected);
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });
  }
  await loadStatus().catch((error) => toast(error.message, true));
  await loadCurrentView();
  startStatusPolling();
}

boot();
