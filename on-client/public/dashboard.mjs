import {
  appendSample, appendGap, trendSummary, completedTrendSummary, normalizeSnapshot, normalizeSecurity, normalizeEvents, localTransportReason,
  HISTORY_WINDOW_MS, seriesSegments, pairedSamples,
  requestDashboardJson, exportMeasurements, readingFreshness, trimHistory,
} from '/dashboard-model.mjs';

const $ = id => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';
const REASONS = Object.freeze({
  NOT_STARTED: '측정을 시작하지 않았습니다.',
  CPU_SAMPLE_UNAVAILABLE: 'CPU 누적 시간이 충분히 변하지 않아 사용률을 계산할 수 없습니다.',
  CPU_INTERVAL_INVALID: 'CPU 측정 구간의 단조시계·측정 시각을 확인할 수 없습니다.',
  CPU_READ_TIMEOUT: 'CPU 측정이 제한 시간 안에 끝나지 않았습니다.',
  DISK_READ_TIMEOUT: '디스크 조회 시간이 초과됐습니다. 다른 정상 측정값은 유지합니다.',
  DISK_READ_IN_PROGRESS: '앞선 디스크 조회가 OS에서 아직 끝나지 않았습니다. 자동 재요청하지 않습니다.',
  DISK_PERMISSION_DENIED: '일반 사용자 권한으로 디스크 정보를 읽지 못했습니다. 권한 상승은 하지 않습니다.',
  DISK_UNSUPPORTED: '현재 운영체제가 이 파일시스템의 조회를 지원하지 않습니다.',
  CPU_READ_FAILED: 'CPU 사용 시간을 읽지 못했습니다(일반 권한 또는 OS API 확인).',
  MEMORY_READ_FAILED: '운영체제의 메모리 정보를 읽지 못했습니다.',
  MEMORY_INVALID: '운영체제 메모리 값의 형식 또는 범위를 검증할 수 없습니다.',
  DISK_READ_FAILED: '앱 파일시스템의 사용 가능 블록 정보를 읽지 못했습니다.',
  DISK_INVALID: '디스크 응답 값의 범위를 검증할 수 없습니다.',
  PC_MEASUREMENT_RESPONSE_INVALID: 'PC 측정 API 응답을 확인할 수 없습니다.',
  MEASUREMENT_CONTRACT_INVALID: '측정값의 단위·출처·시각을 검증할 수 없습니다.',
  MEASUREMENT_INVALID: '측정값의 유효 범위를 확인할 수 없습니다.',
  MEASUREMENT_UNAVAILABLE: '측정 결과를 확인할 수 없습니다.',
  SOURCE_MODE_UNVERIFIED: '조회 결과의 연결 출처를 확인할 수 없습니다.',
  ENGINE_NOT_CONNECTED: '기존 SDP 보안 엔진이 연결되지 않았습니다.',
  DEVICE_STATUS_UNVERIFIED: '현재 기기의 보안 상태를 검증할 수 없습니다.',
  SECURITY_LOOKUP_FAILED: '기기 보안 정보 조회에 실패했습니다.',
  EVENT_LOOKUP_FAILED: '보안 기록 조회에 실패했습니다.',
  EVENT_RESPONSE_INVALID: '보안 기록의 응답 형식을 검증할 수 없습니다.',
  RESPONSE_TOO_LARGE: '응답 크기가 허용 범위를 넘었습니다. 일부만 정상으로 표시하지 않습니다.',
  RESPONSE_CONTRACT_INVALID: 'HTTP 응답의 형식을 검증할 수 없습니다.',
  LOCAL_FETCH_FAILED: '로컬 서버에 접속할 수 없거나 요청 시간이 초과됐습니다.',
  REQUEST_CANCELLED: '조회가 중단됐습니다. 필요한 경우 사용자가 다시 조회하세요.',
  MEASUREMENT_STALE: '이 값은 오래된 관측입니다. 새 측정이 필요합니다.',
  MEASUREMENT_TIME_INVALID: '센서의 관측 시각과 응답 시각이 일치하지 않습니다.',
  DISK_SCOPE_UNVERIFIED: '디스크 측정 대상 파일시스템이 확인되지 않았습니다.',
  SECURITY_STALE: '보안 상태 조회 시각이 오래됐습니다. 기록을 직접 재조회하세요.',
  SOURCE_TIME_UNVERIFIED: '응답 시각과 이번 조회 구간이 맞지 않습니다. PC 시계를 확인하고 직접 재조회하세요.',
});
const reasonText = reason => REASONS[reason] || (typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(reason)
  ? '조회가 실패했습니다. 상태 코드: ' + reason : '측정값의 원인 정보를 확인할 수 없습니다.');
const dateText = iso => {
  if (typeof iso !== 'string' || !Number.isFinite(Date.parse(iso))) return '시각 확인 불가';
  return new Date(iso).toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', timeZoneName: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
};
const titleIso = (element, iso) => { element.title = typeof iso === 'string' ? iso : ''; };
const set = (id, value) => {
  const element = $(id), next = String(value);
  // Do not re-announce identical polite status text on every freshness tick.
  if (element.textContent !== next) element.textContent = next;
};
const safeDuration = (ms) => Number.isFinite(ms) ? Math.round(ms) + ' ms' : '확인 불가';

let latestSnapshot = null;
let latestSecurity = null;
let latestEvents = { status: 'unavailable', reason: 'NOT_STARTED', mode: 'unknown', events: [] };
let history = [];
let lastHistoryNow = null;
let observing = false;
let busy = false;
let generation = 0;
let eventGeneration = 0;
let activeRequest = null;
let activeEventRequest = null;
let scheduled = null;
let freshnessTimer = null;
let securityPending = { identity: false, events: false };

// One host-report reader, shared with the provided student expansion. The OS
// collector is an explicit user-launched CLI, NOT an HTTP endpoint or background scan.
const hostState = { pending: false, latest: null, history: [], error: null, requestId: 0 };
let displayedHostMode = null;
let hostRenderFailed = false;
let hostFailureView = null;
let hostPanel = null;
const MAX_HOST_MODULE_ATTEMPTS = 8;
const HOST_MODULE_TIMEOUT_MS = 12000;
let hostModuleAttempt = 0, hostModuleGeneration = 0, hostModuleLoading = false, hostModuleTimer = null;
// Keep an inert copy of the initial loading layout for a compact, stable
// error state. It contains no report data or interactive controls.
const hostLoadingTemplate = $('integrated-host-root')?.querySelector?.('.host-loading')?.cloneNode?.(true) || null;

// Reusing a renderer must not discard keyboard focus or disclosure state when
// the independent SDP mode changes. No file content is persisted outside this tab.
function hostViewState() {
  const roots = [$('integrated-host-root'), $('host-report-content')];
  const controls = roots.flatMap(root => [...(root.querySelectorAll?.('button, a[href], input, summary') || [])]);
  const key = el => [el.tagName, el.type || '', el.getAttribute?.('aria-label') || '', el.textContent || ''].join('|');
  const active = document.activeElement;
  return {
    open: new Set(roots.flatMap(root => [...(root.querySelectorAll?.('details[open]') || [])])
      .map(detail => detail.querySelector('summary')?.textContent)),
    focus: controls.includes(active) ? key(active) : null,
    key,
  };
}
// Capture only the current attempt's actual focus ownership. The older
// hostFailureView is for restoring logical controls and disclosures after retry.
function hostFocusOwner() {
  const active = document.activeElement;
  return [$('integrated-host-root'), $('host-report-content')].some(root => root.contains?.(active)) ? active : null;
}
function restoreHostView(saved, { restoreFocus = true, preventScroll = true } = {}) {
  let restoredFocus = false;
  for (const root of [$('integrated-host-root'), $('host-report-content')]) {
    for (const detail of root.querySelectorAll?.('details') || []) {
      if (saved.open.has(detail.querySelector('summary')?.textContent)) detail.open = true;
    }
    if (restoreFocus && saved.focus) {
      const target = [...(root.querySelectorAll?.('button, a[href], input, summary') || [])]
        .find(el => saved.key(el) === saved.focus && !el.disabled);
      if (target?.focus) { target.focus({ preventScroll }); restoredFocus = true; }
    }
  }
  return restoredFocus;
}
function showReportPlaceholder(details) {
  if (hostState.latest || details.children.length) return;
  const note = document.createElement('p');
  note.className = 'records-note';
  note.textContent = hostState.pending ? '선택한 보고서를 확인하고 있습니다.'
    : hostState.error ? '선택한 보고서를 표시할 수 없습니다. 내 PC 관제에서 보고서를 다시 선택하세요.'
      : '내 PC 관제에서 보고서를 선택하면 여기에 원천별 세부 정보가 표시됩니다.';
  details.append(note);
}
function renderHostObservation(mode, retry = false) {
  if (!hostPanel) return;
  const normalizedMode = ['connected', 'demo', 'disconnected'].includes(mode) ? mode : 'unknown';
  if (!retry && (hostRenderFailed || displayedHostMode === normalizedMode)) return;
  const root = $('integrated-host-root');
  const retryControl = root.querySelector?.('.host-loading-actions')?.querySelector?.('button') || root.querySelector?.('button');
  const retryHadFocus = retry && retryControl === document.activeElement;
  const restoringFailure = Boolean(hostFailureView);
  const saved = hostFailureView || hostViewState();
  const focusOwner = hostFocusOwner();
  try {
    const panel = hostPanel(hostState, normalizedMode);
    const details = panel?.querySelector?.('[data-host-report-details]');
    if (!panel || !details) throw Error('HOST_RENDER_UNAVAILABLE');
    showReportPlaceholder(details);
    $('host-report-content').replaceChildren(details);
    $('integrated-host-root').replaceChildren(panel);
    const redraw = hostState.hostRedraw;
    if (typeof redraw === 'function') {
      hostState.hostRedraw = () => {
        const previous = hostViewState();
        const focusOwner = hostFocusOwner();
        try { redraw(); showReportPlaceholder(details); restoreHostView(previous); }
        catch { showHostRenderFailure(previous, false, focusOwner); }
      };
    }
    displayedHostMode = normalizedMode;
    hostRenderFailed = false;
    hostFailureView = null;
    const restoredFocus = restoreHostView(saved, {
      restoreFocus: !restoringFailure || retryHadFocus,
      preventScroll: !restoringFailure,
    });
    if (retryHadFocus && !restoredFocus)
      $('integrated-host-root').querySelector?.('button:not(:disabled), a[href]')?.focus?.();
  } catch {
    showHostRenderFailure(saved, false, focusOwner);
  }
}
function showHostRenderFailure(saved = hostViewState(), moduleExhausted = false, focusOwner = hostFocusOwner()) {
  hostRenderFailed = true;
  hostState.hostRedraw = null;
  hostFailureView ||= saved;
  const root = $('integrated-host-root');
  const report = $('host-report-content');
  const active = document.activeElement;
  const removedOwnedFocus = focusOwner && !focusOwner.isConnected && (active === document.body || active == null);
  const hadHostFocus = root.contains?.(active) || report.contains?.(active) || removedOwnedFocus;
  const notice = document.createElement('p');
  notice.setAttribute('role', 'status');
  notice.textContent = moduleExhausted
    ? '학생 관측 표시를 계속 불러오지 못했습니다. 페이지를 새로고침하거나 기존 화면을 확인하세요. PC 자원 측정과 SDP 조회는 별도로 사용할 수 있습니다.'
    : '학생 관측 표시 확인 불가 · PC 자원 측정과 SDP 조회는 별도로 사용할 수 있습니다. 표시만 다시 열거나 기존 화면을 확인하세요.';
  const retry = document.createElement('button');
  retry.type = 'button'; retry.className = 'button ghost';
  retry.textContent = '학생 관측 표시 다시 열기';
  retry.disabled = moduleExhausted;
  retry.addEventListener('click', () => {
    if (hostPanel) renderHostObservation(latestSecurity?.mode, true);
    else loadHostModule();
  });
  const original = document.createElement('a');
  original.href = '/'; original.textContent = '기존 ALEPH 화면 열기';
  const fallback = hostLoadingTemplate?.cloneNode(true);
  const actions = fallback?.querySelector('.host-loading-actions');
  const status = fallback?.querySelector('[role="status"]');
  if (actions && status) {
    for (const value of fallback.querySelectorAll('[data-host-card] strong')) value.textContent = '확인 불가';
    const hint = fallback.querySelector('p[aria-hidden="true"]');
    if (hint) hint.textContent = '표시를 다시 열어도 문제가 지속되면 기존 ALEPH 화면에서 상태를 확인하세요. 이 오류는 로컬 PC 측정이나 SDP 연결을 변경하지 않습니다.';
    actions.removeAttribute('aria-hidden');
    actions.replaceChildren(retry, original);
    status.replaceWith(notice);
    root.replaceChildren(fallback);
  } else root.replaceChildren(notice, retry, original);
  const detail = document.createElement('p');
  detail.textContent = '보고서 표시 확인 불가 · 예시 값으로 대체하지 않습니다.';
  report.replaceChildren(detail);
  if (hadHostFocus) {
    if (moduleExhausted) { notice.tabIndex = -1; notice.focus?.(); }
    else retry.focus?.();
  }
}

// Loading the optional student view must not prevent independent PC/SDP controls
// from initializing. Explicit retries use bounded same-origin paths for the
// same file; distinct HTTP paths avoid joining an earlier stalled fetch.
function loadHostModule() {
  if (hostPanel || hostModuleLoading) return;
  if (hostModuleAttempt >= MAX_HOST_MODULE_ATTEMPTS) { showHostRenderFailure(undefined, true); return; }
  const attempt = ++hostModuleAttempt;
  const generation = ++hostModuleGeneration;
  const hostModuleUrl = attempt === 1 ? '/student/extension.mjs' : `/student/extension-retry-${attempt}.mjs`;
  hostModuleLoading = true;
  const root = $('integrated-host-root');
  const retry = root.querySelector?.('.host-loading-actions')?.querySelector?.('button') || root.querySelector?.('button');
  const status = root.querySelector?.('[role="status"]');
  if (retry) {
    retry.setAttribute('aria-disabled', 'true');
    retry.textContent = '학생 관측 표시를 다시 불러오는 중…';
  }
  if (hostRenderFailed && status) status.textContent = '학생 관측 표시를 다시 불러오는 중입니다.';
  const fail = () => {
    if (generation !== hostModuleGeneration || !hostModuleLoading) return;
    clearTimeout(hostModuleTimer); hostModuleTimer = null; hostModuleLoading = false;
    showHostRenderFailure(undefined, attempt >= MAX_HOST_MODULE_ATTEMPTS);
  };
  const deadline = performance.now() + HOST_MODULE_TIMEOUT_MS;
  hostModuleTimer = setTimeout(fail, HOST_MODULE_TIMEOUT_MS);
  import(hostModuleUrl).then(module => {
    if (generation !== hostModuleGeneration || !hostModuleLoading) return;
    if (performance.now() >= deadline || typeof module?.hostPanel !== 'function') { fail(); return; }
    clearTimeout(hostModuleTimer); hostModuleTimer = null; hostModuleLoading = false;
    hostPanel = module.hostPanel;
    renderHostObservation(latestSecurity?.mode, true);
  }, fail);
}

function headerClock() { set('header-clock', new Date().toLocaleString('ko-KR', { hour12: false })); }
headerClock();

async function fetchJson(path, controller) {
  return requestDashboardJson(path, { signal: controller.signal, fetchImpl: fetch });
}

function updateControls() {
  // Keep the initiating control focusable while its operation changes state.
  // Click handlers enforce these states for pointer and keyboard activation.
  $('start').setAttribute('aria-disabled', String(observing || busy));
  $('stop').setAttribute('aria-disabled', String(!observing && !busy));
  $('sample-once').setAttribute('aria-disabled', String(observing || busy));
  document.body.dataset.running = String(observing);
  // An HTTP success does not imply that even one sensor returned a reading.
  // Header state must agree with the individual cards and their freshness.
  const now = Date.now();
  const metrics = ['cpu', 'memory', 'disk'].map(key => latestSnapshot?.metrics?.[key]);
  const observed = metrics.filter(metric => metric?.status === 'ok');
  const fresh = observed.filter(metric => readingFreshness(metric.measuredAt, now) === 'recent');
  const invalidClock = observed.some(metric => ['clock_skew', 'unverifiable'].includes(readingFreshness(metric.measuredAt, now)));
  const headline = observing ? '실측 진행 중' : busy ? '측정 중'
    : !latestSnapshot ? '관측 대기'
      : latestSnapshot.status !== 'ok' || !observed.length ? '측정 실패 · 다시 측정 필요'
        : !fresh.length ? (invalidClock ? '측정 시각 불일치 · 다시 측정 필요' : '측정값 오래됨 · 다시 측정 필요')
          : fresh.length < metrics.length ? '일부 측정 실패 · 관측 중지'
            : '관측 중지 · 마지막 값';
  set('live-state', headline);
}

function showMetric(key, snapshot) {
  const element = $(key + '-card');
  const metric = snapshot?.metrics?.[key];
  const freshness = readingFreshness(metric?.measuredAt);
  const valid = metric?.status === 'ok' && freshness === 'recent';
  element.dataset.state = !snapshot ? 'idle' : valid ? 'ok' : 'unavailable';
  set(key + '-value', !snapshot ? '미측정' : valid ? metric.value.toFixed(key === 'disk' ? 2 : 1) : '확인 불가');
  set(key + '-unit', key === 'disk' ? 'GiB' : '%');
  const stamp = metric?.measuredAt || null;
  set(key + '-time', stamp ? (metric.status === 'ok' ? '' : '조회 시도 ') + dateText(stamp) : '미측정');
  titleIso($(key + '-time'), stamp);
  const reason = !metric ? 'NOT_STARTED' : metric.status !== 'ok' ? metric.reason
    : !valid ? (freshness === 'stale' ? 'MEASUREMENT_STALE' : 'MEASUREMENT_TIME_INVALID') : null;
  set(key + '-reason', reason ? reasonText(reason) : observing ? '현재 관측 · OS 원천' : '마지막 실측 · 관측 중지');
  if (key === 'cpu') set('cpu-detail', valid ? '두 OS 표본의 간격 ' + safeDuration(metric.windowMs) + ' · 시스템 전체 CPU' : '두 시점의 OS 누적 시간 차이');
  if (key === 'memory') set('memory-detail', valid
    ? '사용 ' + metric.usedGiB.toFixed(2) + ' / 총 ' + metric.totalGiB.toFixed(2) + ' GiB · free 기준'
    : 'os.freemem 기준 · OS별 캐시 처리 방식이 다름');
  if (key === 'disk') set('disk-detail', '앱 파일시스템의 OS 보고 여유 공간 · 할당량/네트워크 드라이브 예외 별도');
}

function showSecurity() {
  const info = latestSecurity;
  const mode = info?.mode || 'unknown';
  renderHostObservation(mode);
  const checkedAt = info?.checkedAt;
  const freshness = readingFreshness(checkedAt);
  const current = freshness === 'recent';
  const timeReason = freshness === 'stale' ? 'SECURITY_STALE' : 'SOURCE_TIME_UNVERIFIED';
  const labels = { compliant: '기준 충족', noncompliant: '기준 미충족', unknown: '확인 불가' };
  const sessions = { active: '활성', expired: '만료', revoked: '철회', unknown: '확인 불가' };
  const time = checkedAt ? dateText(checkedAt) : '조회 시각 확인 불가';
  let description;
  if (securityPending.identity) {
    description = 'SDP 정책 조회 중 · 이전 결과는 현재 연결의 확인이 아닙니다. ' + time;
  } else if (mode === 'demo') {
    description = info?.status === 'ok' && current
      ? 'SDP 예제 DEMO · 실제 보안 정책 판정이 아닙니다. ' + time
      : 'SDP 예제 DEMO · 정책 결과 확인 불가. '
        + reasonText(info?.status !== 'ok' ? info?.reason || 'SECURITY_LOOKUP_FAILED' : timeReason) + ' · ' + time;
  } else if (mode === 'disconnected') {
    description = 'SDP 미연결 · PC 자원 측정이나 로컬 보고서 조회 성공과 무관합니다. ' + time;
  } else if (mode !== 'connected') {
    description = 'SDP 연결 확인 불가 · ' + reasonText(info?.reason || 'SOURCE_MODE_UNVERIFIED') + ' · 직접 다시 조회하세요.';
  } else if (info?.status !== 'ok' || !current) {
    description = 'SDP 어댑터 연결 구성 · 정책 결과 확인 불가. '
      + reasonText(info?.status !== 'ok' ? info?.reason || 'SECURITY_LOOKUP_FAILED' : timeReason)
      + ' · ' + time;
  } else {
    description = 'SDP 기기 정책 ' + labels[info.value]
      + ' · 세션 ' + sessions[info.sessionStatus] + ' · 조회 ' + time
      + ' · 이 값은 원천 정책 보고이며 OS 전체의 안전을 뜻하지 않습니다.';
  }
  set('sdp-policy-detail', description);
}

function svg(tag, attrs = {}, label = null) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  if (label !== null) el.textContent = label;
  return el;
}

function advanceHistoryClock(now) {
  // Both acquisition and freshness rendering can be the first work after a
  // browser clock rollback. Record it before either mutates the history.
  if (lastHistoryNow !== null && now < lastHistoryNow && history.length) history = appendGap(history, now);
  lastHistoryNow = now;
}

let chartWidth = 0;

function renderChart() {
  const plot = $('resource-chart');
  if (!plot) return;
  const width = plot.clientWidth || 920;
  const height = 224;
  const left = 40, top = 10, right = width - 12, bottom = height - 28;
  const y = value => bottom - value / 100 * (bottom - top);
  if (width !== chartWidth) {
    // Match SVG coordinates to CSS pixels and keep the labels tied to the plot.
    plot.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    const axis = [];
    const labelStyle = { fill: '#a5b4c9', 'font-size': 12 };
    for (const percent of [0, 25, 50, 75, 100]) {
      const row = y(percent);
      axis.push(svg('line', { x1: left, y1: row, x2: right, y2: row, stroke: 'rgba(164,195,223,.16)', 'stroke-dasharray': percent ? '3 6' : 'none' }));
      axis.push(svg('text', { ...labelStyle, x: left - 8, y: row + 4, 'text-anchor': 'end' }, percent + '%'));
    }
    for (const [position, anchor, label] of [[left, 'start', '10분 전'], [(left + right) / 2, 'middle', '5분 전'], [right, 'end', '현재']]) {
      axis.push(svg('text', { ...labelStyle, x: position, y: bottom + 20, 'text-anchor': anchor }, label));
    }
    $('resource-chart-axes').replaceChildren(...axis);
    chartWidth = width;
  }
  const now = Date.now();
  advanceHistoryClock(now);
  history = trimHistory(history, now);
  const elements = [];
  const chartSeries = [
    { key: 'cpu', color: '#85efd7' },
    { key: 'memory', color: '#7faaff', dash: '7 5' },
  ];
  const t0 = now - HISTORY_WINDOW_MS;
  const x = time => left + Math.max(0, Math.min(1, (time - t0) / HISTORY_WINDOW_MS)) * (right - left);
  for (const item of chartSeries) {
    const segments = seriesSegments(history, item.key);
    for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
      const segment = segments[sIdx];
      const coords = segment.map(point => [x(point.time).toFixed(2), y(point.value).toFixed(2)]);
      const points = coords.map(([cx, cy]) => cx + ',' + cy);
      if (points.length >= 2) {
        elements.push(svg('polyline', {
          points: points.join(' '), fill: 'none', stroke: item.color,
          'stroke-dasharray': item.dash || 'none', 'stroke-width': 2.6, 'stroke-linejoin': 'round', 'stroke-linecap': 'round',
        }));
      }
      for (let pIdx = 0; pIdx < coords.length; pIdx += 1) {
        const [cx, cy] = coords[pIdx];
        const isLatest = sIdx === segments.length - 1 && pIdx === coords.length - 1;
        if (isLatest) {
          elements.push(svg('circle', { cx, cy, r: 6.5, fill: item.color, 'fill-opacity': 0.2 }));
        }
        elements.push(svg('circle', { cx, cy, r: isLatest ? 3.6 : 2.8, fill: item.color, stroke: '#0c1626', 'stroke-width': 1.2 }));
      }
    }
  }
  const series = $('resource-chart-series');
  if (elements.length || series.children.length) series.replaceChildren(...elements);
  renderMeasurementRecords();
  const activeTrend = trendSummary(history);
  const trend = activeTrend || completedTrendSummary(history);
  const historical = !activeTrend && Boolean(trend);
  $('chart-empty').hidden = elements.length > 0;
  const verified = pairedSamples(history);
  set('sample-count', verified.length + '개');
  set('last-sample', verified.length ? dateText(new Date(verified.at(-1).time).toISOString()) : '없음');
  if (!trend) {
    set('trend-headline', '표본 대기');
    set('trend-copy', '같은 연속 구간에서 CPU와 메모리가 함께 측정된 표본이 두 개 쌓이면 변화량을 표시합니다.');
    return;
  }
  const signed = n => (n > 0 ? '+' : '') + n.toFixed(1);
  set('trend-headline', (historical ? '완료 구간 · ' : '') + 'CPU ' + signed(trend.cpuDelta) + ' %p');
  set('trend-copy', (historical ? '과거의 마지막 비교 가능한 완료 구간이며 현재 추이가 아닙니다. ' : '')
    + '메모리 ' + signed(trend.memoryDelta) + ' %p · 연속 관측 ' + trend.cpuSamples + '개. 관측 최대 CPU ' + trend.cpuPeak.toFixed(1) + '%, 메모리 ' + trend.memoryPeak.toFixed(1) + '%(표본 최대, 실제 절대 피크 아님). 구간 ' + dateText(new Date(trend.from).toISOString()) + ' → ' + dateText(new Date(trend.to).toISOString()) + '. 보안 위협이나 원인 판정이 아닙니다.');
}

let lastRenderedRows = null;
let lastRenderedHistoryLength = -1;

// Narrow tables show the name alongside each value. Screen readers use the
// column headers in either layout, so the duplicate visual label stays hidden.
function recordCell(name, value) {
  const cell = document.createElement('td');
  cell.setAttribute('role', 'cell');
  const label = document.createElement('span');
  label.className = 'record-column-label';
  label.setAttribute('aria-hidden', 'true');
  label.textContent = name;
  if (typeof value === 'string') {
    const text = document.createElement('span');
    text.textContent = value;
    cell.append(label, text);
  } else cell.append(label, value);
  return cell;
}

function renderMeasurementRecords(force = false) {
  const rows = history.slice(-20).reverse();
  // A bounded buffer can gain a same-timestamp gap without changing length.
  // Compare immutable row identities, not only length and the last timestamp.
  if (!force && lastRenderedHistoryLength === history.length && lastRenderedRows
      && rows.length === lastRenderedRows.length && rows.every((row, i) => row === lastRenderedRows[i])) return;
  lastRenderedHistoryLength = history.length;
  lastRenderedRows = rows;

  const target = $('measurement-body');
  target.replaceChildren();
  $('export-measurements').disabled = history.length === 0;
  set('measurement-note', '최근 10분 이 탭 기록 ' + history.length + '개 · 화면은 최근 20개, JSON은 보관 중인 전체(최대 120개) · 계정/보안 로그 제외');
  if (!rows.length) {
    const row = document.createElement('tr'), cell = document.createElement('td');
    row.setAttribute('role', 'row'); cell.setAttribute('role', 'cell');
    cell.colSpan = 5; cell.textContent = '관측 기록 없음 · 예시 수치를 채우지 않습니다.';
    row.append(cell); target.append(row); return;
  }
  for (const point of rows) {
    const row = document.createElement('tr'), stamp = document.createElement('time');
    row.setAttribute('role', 'row');
    stamp.dateTime = new Date(point.time).toISOString();
    stamp.textContent = dateText(stamp.dateTime);
    row.append(recordCell('기록 시각', stamp));
    if (!point.metrics) {
      const gap = document.createElement('td'); gap.colSpan = 4;
      gap.setAttribute('role', 'cell');
      gap.textContent = '관측 중단/실패 구간 · 사용률 0%가 아닙니다.'; row.append(gap);
    } else {
      for (const [key, name] of [['cpu', 'CPU'], ['memory', '메모리'], ['disk', '디스크']]) {
        const metric = point.metrics[key];
        const value = document.createElement('div');
        value.textContent = metric?.status === 'ok' ? metric.value.toFixed(key === 'disk' ? 2 : 1) + ' ' + metric.unit
          : '확인 불가 · ' + reasonText(metric?.reason);
        const time = document.createElement(metric?.measuredAt ? 'time' : 'span');
        time.className = 'sensor-time';
        if (metric?.measuredAt) { time.dateTime = metric.measuredAt; time.title = metric.measuredAt; }
        time.textContent = metric?.measuredAt ? (metric.status === 'ok' ? '' : '조회 시도 ') + dateText(metric.measuredAt) : '측정 시각 없음';
        value.append(time); row.append(recordCell(name, value));
      }
      row.append(recordCell('출처', 'PC 실측 · Node OS 원천'));
    }
    target.append(row);
  }
}
function downloadMeasurements() {
  if (!history.length) return;
  let url, anchor;
  try {
    const data = exportMeasurements(history);
    if (!data.records.length) {
      set('measurement-export-status', '저장할 최근 10분 기록이 없습니다. 직접 새 측정을 시작하세요.');
      return;
    }
    url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    anchor = document.createElement('a');
    anchor.href = url; anchor.download = 'claire-measurements-' + Date.now() + '.json';
    document.body.append(anchor); anchor.click();
    set('measurement-export-status', '측정 기록 JSON 저장을 요청했습니다. 브라우저 다운로드 결과를 확인하세요. 계정·SDP 기록은 포함하지 않습니다.');
  } catch {
    set('measurement-export-status', '측정 기록 저장 확인 불가 · 브라우저 다운로드 권한과 저장 공간을 확인한 뒤 직접 다시 누르세요. 이 탭의 관측 기록은 유지됩니다.');
  } finally {
    anchor?.remove();
    // A requested download is not proof that the browser wrote the file.
    if (url) setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function eventReadLabel(data) {
  return data.mode === 'demo' ? '예제 DEMO · 실제 사건 아님' : 'SDP 본인 범위 기록';
}

function showEventReadSummary(data) {
  const freshness = readingFreshness(data.checkedAt);
  const suffix = freshness === 'recent' ? ''
    : freshness === 'stale' ? ' · 조회 오래됨' : ' · 조회 시각 확인 불가';
  const selected = $('event-filter').value;
  const shown = data.events.filter(row => selected === 'all' || row.kind === selected).length;
  set('events-origin', eventReadLabel(data) + suffix);
  set('events-note', '받은 기록 ' + data.events.length + '건 중 ' + shown + '건 표시 · '
    + (data.mode === 'demo' ? '전부 설명용 예제' : '본인 범위 최대 40건')
    + (data.total !== null ? ' · 원천 전체 ' + data.total + '건' + (data.truncated ? ' (나머지 생략)' : '') : '')
    + ' · 마지막 조회 ' + (data.checkedAt ? dateText(data.checkedAt) : '시각 확인 불가')
    + (suffix ? suffix + ' (과거 기록 · 수동 재조회 필요)' : ''));
}

function redrawEvents() {
  $('records-panel').setAttribute('aria-busy', String(securityPending.events));
  const data = latestEvents;
  if (securityPending.events) {
    // A previous DEMO row must never lose its provenance while a new read
    // is pending. Keep the prior source and avoid claiming a fresh result.
    const previous = latestEvents.status === 'ok' ? eventReadLabel(latestEvents) : null;
    set('events-origin', 'SDP 기록 조회 중 · ' + (previous ? '이전 ' + previous : '검증된 이전 기록 없음'));
    set('events-note', previous
      ? '기록 재조회 중 · 아래 내용은 이전 ' + previous + '이며 새 결과가 아닙니다.'
      : '기록 재조회 중 · 이전에 확인된 기록이 없습니다.');
    if (!previous) return;
    // Filtering is local: keep the previous source and pending notice while
    // applying the user's selection to the already available rows.
  } else {
    const mode = data.mode;
    // Configured adapter and verified event data are different claims.
    set('events-origin', data.status !== 'ok'
      ? mode === 'demo' ? '예제 DEMO · 기록 확인 불가'
        : mode === 'connected' ? 'SDP 조회 실패 · 기록 확인 불가'
          : mode === 'disconnected' ? 'SDP 미연결' : 'SDP 연결 확인 불가'
      : eventReadLabel(data));
  }
  const body = $('events-body');
  const emptyRow = message => {
    const tr = document.createElement('tr'), td = document.createElement('td');
    tr.setAttribute('role', 'row');
    td.setAttribute('role', 'cell');
    td.colSpan = 5;
    td.textContent = message;
    tr.append(td); body.append(tr);
  };
  body.replaceChildren();
  if (data.status !== 'ok') {
    emptyRow('확인 불가 — ' + reasonText(data.reason || 'EVENT_LOOKUP_FAILED'));
    set('events-note', '기록을 읽지 못했습니다. 빈 기록이나 안전 상태로 간주하지 않습니다.' + (data.checkedAt ? ' · 조회 ' + dateText(data.checkedAt) : ''));
    return;
  }
  const selected = $('event-filter').value;
  const items = data.events.filter(row => selected === 'all' || row.kind === selected);
  if (!securityPending.events) showEventReadSummary(data);
  if (!items.length) {
    emptyRow('표시할 기록이 없습니다. 전체 환경에 사건이 없다는 뜻은 아닙니다.');
    return;
  }
  const labels = ['발생 시각', '종류', '사건 ID', '요약', '업무 앱'];
  for (const row of items) {
    const tr = document.createElement('tr');
    tr.setAttribute('role', 'row');
    const eventTime = document.createElement('time'); eventTime.dateTime = row.at; eventTime.textContent = dateText(row.at);
    const tag = document.createElement('span');
    tag.className = 'event-tag' + (row.kind === 'xdr' ? ' xdr' : '');
    tag.textContent = row.kind === 'xdr' ? 'XDR' : '접속';
    const values = [eventTime, tag, row.id, row.summary || '요약 없음', row.appId || '확인 불가'];
    tr.append(...values.map((value, i) => recordCell(labels[i], value)));
    body.append(tr);
  }
}

async function refreshSecurity() {
  const token = ++eventGeneration;
  activeEventRequest?.abort();
  const controller = new AbortController();
  activeEventRequest = controller;
  securityPending = { identity: true, events: true };
  $('refresh-security').setAttribute('aria-disabled', 'true');
  showSecurity(); redrawEvents();
  const read = async path => {
    const requestedAt = Date.now();
    let response = null, localFailure = null;
    try { response = await fetchJson(path, controller); }
    catch (error) { localFailure = localTransportReason(error); }
    return { response, localFailure, timing: { requestedAt, receivedAt: Date.now() } };
  };
  try {
    // Each independent source updates as it settles. A slow events read cannot
    // hide a finished identity result (or vice versa). Generations reject late replies.
    await Promise.all([
      read('/api/me').then(({ response, timing, localFailure }) => {
        if (token !== eventGeneration) return;
        latestSecurity = normalizeSecurity(response, timing, localFailure);
        securityPending.identity = false;
        showSecurity();
      }),
      read('/api/events').then(({ response, timing, localFailure }) => {
        if (token !== eventGeneration) return;
        latestEvents = normalizeEvents(response, timing, localFailure);
        securityPending.events = false;
        redrawEvents();
      }),
    ]);
  } finally {
    if (token === eventGeneration) {
      activeEventRequest = null;
      $('refresh-security').setAttribute('aria-disabled', 'false');
    }
  }
}

async function measureOnce() {
  if (busy) return;
  busy = true;
  updateControls();
  const token = generation;
  const startedMono = performance.now();
  const controller = new AbortController();
  activeRequest = controller;
  try {
    const requestedAt = Date.now();
    const response = await fetchJson('/api/local-pc', controller);
    const receivedAt = Date.now();
    if (token !== generation) return;
    const snapshot = normalizeSnapshot(response, { requestedAt, receivedAt });
    latestSnapshot = snapshot.status === 'ok' ? snapshot : { status: 'error', reason: snapshot.reason };
    advanceHistoryClock(receivedAt);
    const previousPoint = history.at(-1);
    history = snapshot.status === 'ok' ? appendSample(history, snapshot, receivedAt) : appendGap(history, receivedAt);
    const acquiredPoint = history.at(-1);
    // A failed read is not permission to retry. The user must explicitly restart monitoring.
    const now = Date.now();
    const observedCount = snapshot.status === 'ok' ? ['cpu','memory','disk'].filter(key =>
      snapshot.metrics[key]?.status === 'ok' && readingFreshness(snapshot.metrics[key].measuredAt, now) === 'recent').length : 0;
    const unreliable = snapshot.status !== 'ok' || readingFreshness(snapshot.checkedAt, now) !== 'recent'
      || observedCount !== 3;
    const reused = !unreliable && observedCount === 3
      && (acquiredPoint === previousPoint || !acquiredPoint?.metrics);
    if (unreliable && observing) {
      observing = false;
      // Even a disk-only failure ends this monitoring session. Keep the
      // successfully acquired CPU/memory sample, then close its trend.
      history = appendGap(history, receivedAt);
    }
    for (const key of ['cpu', 'memory', 'disk']) showMetric(key, latestSnapshot.status === 'ok' ? latestSnapshot : { metrics: { [key]: { reason: latestSnapshot.reason } } });
    renderChart();
    set('page-notice', snapshot.status !== 'ok'
      ? 'PC 측정 실패: ' + reasonText(snapshot.reason) + ' · 자동 재시도하지 않습니다.'
      : observedCount === 0
        ? 'PC 측정 실패 · 유효한 실측값 없음 · 조회 ' + dateText(snapshot.checkedAt) + ' · 카드별 사유 확인 후 직접 다시 측정하세요.'
        : (reused ? '이전 PC 측정값 재확인 · 새 표본 없음'
          : observedCount === 3 && !unreliable ? 'PC 실측' : 'PC 일부 실측 · 측정 실패 또는 시각 불일치')
          + ' · ' + dateText(snapshot.checkedAt) + ' · 각 카드에는 독립된 측정 시각과 단위를 표시합니다. 기기 보안 상태는 SDP 원천 조회입니다.'
          + (unreliable ? ' · 관측 중단: 사용자가 다시 시작해야 합니다.' : ''));
  } catch (error) {
    if (token !== generation) return;
    const reason = ['RESPONSE_TOO_LARGE', 'RESPONSE_CONTRACT_INVALID'].includes(error?.message) ? error.message : 'LOCAL_FETCH_FAILED';
    latestSnapshot = { status: 'error', reason };
    if (observing) observing = false;
    for (const key of ['cpu', 'memory', 'disk']) showMetric(key, { metrics: { [key]: { reason: latestSnapshot.reason } } });
    history = appendGap(history);
    renderChart();
    set('page-notice', reasonText(reason) + ' · 이전 값을 정상 측정으로 표시하지 않습니다.');
  } finally {
    if (token === generation) {
      busy = false;
      activeRequest = null;
      updateControls();
      if (observing) scheduled = setTimeout(measureOnce, Math.max(0, 5000 - (performance.now() - startedMono)));
    }
  }
}

function stopObserving(message = '관측이 중지됐습니다. 이전 측정값은 마지막 실측으로만 표시합니다.') {
  const wasActive = observing || busy;
  if (wasActive && history.length) history = appendGap(history);
  observing = false;
  generation += 1;
  if (scheduled) clearTimeout(scheduled);
  scheduled = null;
  activeRequest?.abort();
  activeRequest = null;
  busy = false;
  updateControls();
  if (latestSnapshot?.status === 'ok') for (const key of ['cpu','memory','disk']) showMetric(key, latestSnapshot);
  set('page-notice', message);
  if (wasActive) renderChart();
}

// Repaint stale markers locally without polling the OS, SDP, or AI; this is not an automatic retry.
function repaintFreshness() {
  headerClock();
  if (latestSnapshot?.status === 'ok') for (const key of ['cpu','memory','disk']) showMetric(key, latestSnapshot);
  if (latestSecurity || securityPending.identity) showSecurity();
  if (!securityPending.events && latestEvents.status === 'ok') {
    // Update status and explanatory text without rebuilding event rows,
    // changing filters or issuing another request.
    showEventReadSummary(latestEvents);
  }
  renderChart();
  updateControls(); // Stale/failure heading changes locally; no new OS or SDP requests.
}
function stopFreshnessTimer() {
  if (freshnessTimer !== null) clearInterval(freshnessTimer);
  freshnessTimer = null;
}
function startFreshnessTimer() {
  stopFreshnessTimer();
  if (!document.hidden) freshnessTimer = setInterval(repaintFreshness, 1000);
}

startFreshnessTimer();

$('start').addEventListener('click', () => {
  if (observing || busy) return;
  // A new user-initiated observation session must never join an earlier stopped interval.
  if (history.length) history = appendGap(history);
  observing = true;
  generation += 1;
  updateControls();
  renderChart();
  set('page-notice', '실제 PC 자원 측정 중 · 최초 CPU 사용률을 얻기 위해 두 OS 표본을 관측합니다.');
  void measureOnce();
});
$('stop').addEventListener('click', () => {
  if (observing || busy) stopObserving();
});
$('sample-once').addEventListener('click', () => {
  if (observing || busy) return;
  generation += 1;
  set('page-notice', 'CPU·메모리·디스크 측정 중입니다. 결과가 도착하면 측정값과 시각이 갱신됩니다.');
  void measureOnce();
});
$('refresh-security').addEventListener('click', () => {
  if (!securityPending.identity && !securityPending.events) void refreshSecurity();
});
$('event-filter').addEventListener('change', redrawEvents);
$('export-measurements').addEventListener('click', downloadMeasurements);
// Compact rows often fit without scrolling. Reserve a keyboard stop for tables
// whose container actually overflows, including after resizing or opening details.
if (typeof ResizeObserver === 'function') {
  for (const region of document.querySelectorAll('.record-table')) {
    const observer = new ResizeObserver(() => {
      region.tabIndex = region.scrollWidth > region.clientWidth || region.scrollHeight > region.clientHeight ? 0 : -1;
    });
    observer.observe(region);
    observer.observe(region.querySelector('table'));
  }
}
window.addEventListener('resize', renderChart);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (observing || busy) stopObserving('브라우저 탭이 숨겨져 관측을 중지했습니다. 재개하려면 관측 시작을 누르세요.');
    stopFreshnessTimer();
  } else {
    repaintFreshness();
    startFreshnessTimer();
  }
});
window.addEventListener('pagehide', () => {
  if (hostModuleLoading) {
    hostModuleGeneration += 1;
    hostModuleLoading = false;
    clearTimeout(hostModuleTimer); hostModuleTimer = null;
    showHostRenderFailure(undefined, hostModuleAttempt >= MAX_HOST_MODULE_ATTEMPTS);
  }
  stopObserving('페이지를 떠나 관측을 중지했습니다. 복원 후에는 직접 다시 시작하세요.');
  eventGeneration += 1;
  activeRequest?.abort();
  activeEventRequest?.abort();
  activeEventRequest = null;
  securityPending = { identity: false, events: false };
  $('refresh-security').setAttribute('aria-disabled', 'false');
  $('records-panel').setAttribute('aria-busy', 'false');
  if (scheduled) clearTimeout(scheduled);
  stopFreshnessTimer();
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  // BFCache restores the existing module, not a new initialization. Reset local
  // controls/timers only; never poll, re-authorize, or resume measurement here.
  updateControls();
  startFreshnessTimer();
  for (const key of ['cpu', 'memory', 'disk']) if (latestSnapshot?.status === 'ok') showMetric(key, latestSnapshot);
  showSecurity();
  redrawEvents();
  renderChart();
});

updateControls();
for (const key of ['cpu', 'memory', 'disk']) showMetric(key, null);
loadHostModule();
showSecurity();
renderChart();
void refreshSecurity();
