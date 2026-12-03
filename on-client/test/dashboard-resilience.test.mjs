// Synthetic response/DOM tests of shipped code. No probes, elevation or real SDP data.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import * as model from '../public/dashboard-model.mjs';
import { hostPanel as actualHostPanel } from '../student/extension.mjs';
import { collectHostObservation } from '../student/collect-host.mjs';

const flush = async () => { for (let n = 0; n < 3; n++) await new Promise(resolve => setImmediate(resolve)); };
const iso = time => new Date(time).toISOString();
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const identity = (time = Date.now()) => ({ ok: true, meta: { mode: 'connected', checkedAt: iso(time) }, data: {
  user: { id: 'test-user', label: 'Synthetic user' }, device: { id: 'test-device', label: 'Synthetic device', status: 'compliant' },
  session: { id: 'test-session', status: 'active' },
} });
const events = (time = Date.now()) => ({ ok: true, data: [], meta: { mode: 'connected', checkedAt: iso(time) } });
const sample = () => {
  const now = Date.now();
  const metric = (value, unit, source, extra = {}) => ({ status: 'ok', value, unit, source, measuredAt: iso(now), ...extra });
  return { ok: true, data: { schema: 'claire.local-pc.v1', scope: 'local-machine', checkedAt: iso(now), metrics: {
    cpu: metric(30, '%', 'os.cpus', { measuredFrom: iso(now - 400), windowMs: 400 }),
    memory: metric(50, '%', 'os.totalmem/os.freemem', { usedGiB: 4, totalGiB: 8 }),
    disk: metric(20, 'GiB', 'fs.statfs', { scope: 'project-filesystem' }),
  } } };
};

class Element {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase(); this.handlers = new Map(); this.children = []; this.dataset = {};
    this.value = 'all'; this.disabled = false; this.hidden = false; this._text = ''; this.writes = 0;
    this.attributes = new Map(); this.style = {}; this.parentElement = null;
    this.ownerDocument = null; this.className = ''; this.open = false;
  }
  get isConnected() { return this === this.ownerDocument?.body || this.parentElement?.isConnected === true; }
  set textContent(value) { this.replaceChildren(); this._text = String(value); this.writes++; }
  get textContent() { return this._text + this.children.map(child => child.textContent || '').join(''); }
  append(...children) { for (const child of children) { if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(item => item !== child); child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) {
    if (this.children.some(child => child.contains(this.ownerDocument?.activeElement))) this.ownerDocument.activeElement = this.ownerDocument.body;
    for (const child of this.children) child.parentElement = null;
    this.children = []; this._text = ''; this.append(...children);
  }
  replaceWith(replacement) {
    if (!this.parentElement) return;
    const parent = this.parentElement, index = parent.children.indexOf(this); if (index < 0) return;
    if (this.contains(this.ownerDocument?.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    parent.children[index] = replacement; replacement.parentElement = parent; this.parentElement = null;
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(name, fn) { const previous = this.handlers.get(name); this.handlers.set(name, previous ? event => { previous(event); return fn(event); } : fn); }
  matches(selector) {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector === 'details[open]') return this.tagName === 'DETAILS' && this.open;
    if (selector === 'button:not(:disabled)') return this.tagName === 'BUTTON' && !this.disabled;
    if (selector === 'a[href]') return this.tagName === 'A' && Boolean(this.href || this.getAttribute('href'));
    if (selector === '[data-host-report-details]') return this.getAttribute('data-host-report-details') !== null;
    if (selector === '[role="status"]') return this.getAttribute('role') === 'status';
    if (selector === 'p[aria-hidden="true"]') return this.tagName === 'P' && this.getAttribute('aria-hidden') === 'true';
    if (selector.startsWith('.')) return this.className.split(/\s+/u).includes(selector.slice(1));
    return this.tagName === selector.toUpperCase();
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  querySelectorAll(selector) {
    const parts = selector.split(',').map(part => part.trim());
    const matches = node => parts.some(part => part === '[data-host-card] strong'
      ? node.tagName === 'STRONG' && node.parentElement?.getAttribute('data-host-card') !== null
      : node.matches(part));
    const found = [];
    const visit = node => { for (const child of node.children) { if (matches(child)) found.push(child); visit(child); } };
    visit(this); return found;
  }
  cloneNode(deep = false) {
    const copy = new Element(this.tagName); copy.ownerDocument = this.ownerDocument; copy.className = this.className;
    copy._text = this._text; copy.attributes = new Map(this.attributes); copy.open = this.open;
    if (deep) for (const child of this.children) copy.append(child.cloneNode(true));
    return copy;
  }
  contains(child) { return child === this || this.children.some(el => el.contains?.(child)); }
  click() { if (!this.disabled) return this.handlers.get('click')?.({ target: this }); }
  remove() {
    if (!this.parentElement) return;
    if (this.contains(this.ownerDocument?.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.parentElement.children = this.parentElement.children.filter(el => el !== this); this.parentElement = null;
  }
  focus(options = {}) { this.focused = true; this.focusOptions = options; if (this.ownerDocument && this.isConnected && !this.disabled) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
}

async function browser(t, { delayedEvents = false, throwingPanel = false, blockedDownload = false, layoutFailureFixture = false, failedModule = false, pendingModule = false, transportFailure = false, actualHost = false } = {}) {
  const elements = new Map(), timers = new Map(), calls = [], deferred = [];
  let timerId = 0;
  const window = new Element(), document = new Element(); document.body = new Element('body'); document.body.ownerDocument = document; document.activeElement = document.body; document.hidden = false;
  const make = tag => { const element = new Element(tag); element.ownerDocument = document; return element; };
  document.getElementById = id => { if (!elements.has(id)) { const element = make(); element.id = id; elements.set(id, element); document.body.append(element); } return elements.get(id); };
  document.createElement = tag => make(tag); document.createElementNS = (_, tag) => make(tag);
  let failPanel = throwingPanel, failModule = failedModule, holdModule = pendingModule;
  const moduleAttempts = [], moduleWaiters = [];
  if (layoutFailureFixture) {
    const template = make('div'); template.className = 'host-loading';
    const cards = make('div'); const card = make('article'); card.setAttribute('data-host-card', 'network'); card.append(make('strong')); cards.append(card);
    const actions = make('div'); actions.className = 'host-loading-actions'; actions.setAttribute('aria-hidden', 'true');
    const status = make('p'); status.setAttribute('role', 'status');
    const hint = make('p'); hint.setAttribute('aria-hidden', 'true');
    template.append(cards, actions, status, hint); document.getElementById('integrated-host-root').append(template);
  }
  const fetch = async path => {
    calls.push(path);
    if (path === '/api/local-pc') return json(sample());
    if (transportFailure && path === '/api/me') throw Error('private synthetic detail');
    if (transportFailure && path === '/api/events') return new Response('invalid', { headers: { 'content-type': 'text/html' } });
    if (path === '/api/events' && delayedEvents) return new Promise(resolve => deferred.push(resolve));
    return json(path === '/api/me' ? identity() : events());
  };
  const hostPanel = (state, mode) => {
    if (failPanel) throw Error('PRIVATE_HOST_RENDER_DETAIL');
    if (actualHost) {
      const panel = actualHostPanel(state, mode), redraw = state.hostRedraw;
      state.hostRedraw = () => { if (failPanel) throw Error('PRIVATE_HOST_RENDER_DETAIL'); redraw(); };
      return panel;
    }
    const region = make('section'), detail = make('div'); detail.setAttribute('data-host-report-details', '');
    if (layoutFailureFixture) {
      const button = make('button'); button.type = 'button'; button.textContent = '보고서 선택'; button.setAttribute('aria-label', '보고서 선택');
      const details = make('details'), summary = make('summary'); summary.textContent = '원천별 관측 상태'; details.append(summary); detail.append(details);
      region.append(button); state.hostRedraw = () => { if (failPanel) throw Error('PRIVATE_HOST_RENDER_DETAIL'); };
    }
    region.append(detail);
    return region;
  };
  const loadStudentModule = url => {
    moduleAttempts.push(url);
    if (holdModule) return new Promise((resolve, reject) => moduleWaiters.push({ resolve, reject }));
    return failModule ? Promise.reject(Error('PRIVATE_MODULE_LOAD_DETAIL')) : Promise.resolve({ hostPanel });
  };
  class LocalURL extends URL {}
  LocalURL.createObjectURL = () => { if (blockedDownload) throw Error('PRIVATE_DOWNLOAD_DETAIL'); return 'blob:synthetic-test'; };
  const revoked = []; LocalURL.revokeObjectURL = value => revoked.push(value);
  const context = vm.createContext({ ...model, hostPanel, loadStudentModule, console, document, window, fetch, AbortController,
    URL: LocalURL, Blob, Response, TextDecoder, performance, structuredClone,
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay, type: 'timeout' }); return id; },
    clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay, type: 'interval' }); return id; },
    clearInterval: id => timers.delete(id),
  });
  t.after(() => window.handlers.get('pagehide')?.({ persisted: false }));
  const source = (await readFile(new URL('../public/dashboard.mjs', import.meta.url), 'utf8'))
    .replace(/^(?:import\s*\{[\s\S]*?\}\s*from\s*['"][^'"]+['"];\s*)+/u, '')
    .replace('import(hostModuleUrl)', 'loadStudentModule(hostModuleUrl)');
  if (actualHost) {
    const previousDocument = globalThis.document, previousWindow = globalThis.window;
    globalThis.document = document; globalThis.window = window;
    window.location = { pathname: '/dashboard.html' };
    window.setInterval = context.setInterval; window.clearInterval = context.clearInterval;
    t.after(() => {
      if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
      if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow;
    });
  }
  vm.runInContext(source, context);
  await flush();
  return { get: document.getElementById, context, window, document, timers, calls, deferred, revoked, moduleAttempts, moduleWaiters, hostPanel,
    setPanelFailure: value => { failPanel = value; }, setModuleFailure: value => { failModule = value; }, setModulePending: value => { holdModule = value; } };
}

test('identity result appears without waiting for a slow independent events response', async t => {
  const b = await browser(t, { delayedEvents: true });
  assert.match(b.get('sdp-policy-detail').textContent, /기준 충족/);
  assert.match(b.get('events-note').textContent, /조회 중/);
  assert.equal(b.get('refresh-security').getAttribute('aria-disabled'), 'true');
  b.get('refresh-security').click();
  assert.equal(b.calls.filter(path => path === '/api/events').length, 1, 'an unavailable refresh cannot duplicate an in-flight read');
  b.deferred[0](json(events())); await flush();
  assert.equal(b.get('refresh-security').getAttribute('aria-disabled'), 'false');
});

test('changing event filter and freshness ticks cannot erase the in-flight state', async t => {
  const b = await browser(t, { delayedEvents: true });
  b.get('event-filter').value = 'xdr'; b.get('event-filter').handlers.get('change')?.();
  for (const timer of [...b.timers.values()]) if (timer.type === 'interval') timer.fn();
  assert.match(b.get('events-note').textContent, /조회 중/);
  assert.equal(b.get('records-panel').getAttribute('aria-busy'), 'true');
  b.deferred[0](json(events())); await flush();
  assert.equal(b.get('records-panel').getAttribute('aria-busy'), 'false');
});

test('event filters apply to previous DEMO rows during a slow refresh without another request', async t => {
  const b = await browser(t, { delayedEvents: true });
  const reply = events();
  reply.meta.mode = 'demo';
  const row = (kind, id) => ({
    id, kind, at: reply.meta.checkedAt, summary: 'Synthetic display record', appId: null,
    evidence: [], rules: [], supportedActions: [],
    state: { access: 'unknown', session: 'unknown', device: 'unknown' },
  });
  reply.data = [row('access', 'previous-access'), row('xdr', 'previous-xdr')];
  b.deferred[0](json(reply)); await flush();
  assert.equal(b.get('events-body').children.length, 2);

  b.get('refresh-security').click(); await flush();
  b.get('event-filter').value = 'xdr'; b.get('event-filter').handlers.get('change')();
  assert.equal(b.get('events-body').children.length, 1);
  assert.match(b.get('events-body').textContent, /previous-xdr/);
  assert.doesNotMatch(b.get('events-body').textContent, /previous-access/);
  assert.match(b.get('events-origin').textContent, /조회 중.*이전 예제 DEMO/);
  assert.match(b.get('events-note').textContent, /이전 예제 DEMO.*새 결과가 아닙니다/);
  assert.equal(b.get('records-panel').getAttribute('aria-busy'), 'true');
  assert.equal(b.get('refresh-security').getAttribute('aria-disabled'), 'true');
  assert.equal(b.calls.filter(path => path === '/api/events').length, 2);

  b.get('event-filter').value = 'access'; b.get('event-filter').handlers.get('change')();
  assert.match(b.get('events-body').textContent, /previous-access/);
  assert.doesNotMatch(b.get('events-body').textContent, /previous-xdr/);
  const updated = events(); updated.meta.mode = 'demo';
  updated.data = [row('access', 'current-access'), row('xdr', 'current-xdr')];
  b.deferred[1](json(updated)); await flush();
  assert.equal(b.get('events-body').children.length, 1);
  assert.match(b.get('events-body').textContent, /current-access/);
  assert.doesNotMatch(b.get('events-body').textContent, /current-xdr|previous-/);
  assert.equal(b.get('records-panel').getAttribute('aria-busy'), 'false');
});

test('events and identity reject stale/future envelopes even when optional coverage is absent', () => {
  const now = Date.now(), timing = { requestedAt: now, receivedAt: now + 100 };
  for (const time of [now - 60000, now + 60000]) {
    assert.equal(model.normalizeEvents(events(time), timing).status, 'unavailable');
    assert.equal(model.normalizeSecurity(identity(time), timing).status, 'unavailable');
  }
  assert.equal(model.normalizeEvents(events(now), timing).status, 'ok');
  assert.equal(model.normalizeSecurity(identity(now), timing).status, 'ok');
});

test('invalid request timing is not accepted merely because coverage is absent', () => {
  const now = Date.now();
  for (const timing of [{}, { requestedAt: now + 1, receivedAt: now }, { requestedAt: NaN, receivedAt: now }]) {
    assert.equal(model.normalizeEvents(events(now), timing).status, 'unavailable');
    assert.equal(model.normalizeSecurity(identity(now), timing).status, 'unavailable');
  }
});

test('one host-panel render failure cannot disable the independent PC measurement controls', async t => {
  const b = await browser(t, { throwingPanel: true });
  assert.match(b.get('integrated-host-root').textContent, /확인 불가/);
  assert.doesNotMatch(b.get('integrated-host-root').textContent, /PRIVATE_HOST_RENDER_DETAIL/);
  b.get('sample-once').click(); await flush();
  assert.equal(b.get('cpu-value').textContent, '30.0');
  assert.equal(b.get('sample-once').getAttribute('aria-disabled'), 'false');
});

test('initial host render failure exposes accessible retry and returns focus to the recovered panel', async t => {
  const b = await browser(t, { throwingPanel: true, layoutFailureFixture: true });
  const root = b.get('integrated-host-root'), actions = root.querySelector('.host-loading-actions');
  const retry = actions.querySelector('button'), original = actions.querySelector('a[href]');
  assert.ok(retry); assert.ok(original);
  assert.equal(actions.getAttribute('aria-hidden'), null);
  assert.match(root.querySelector('[role="status"]').textContent, /확인 불가/);
  retry.focus(); b.setPanelFailure(false); retry.click(); await flush();
  const recovered = root.querySelector('button');
  assert.equal(recovered?.textContent, '보고서 선택');
  assert.equal(b.document.activeElement, recovered);
  assert.notEqual(recovered.focusOptions?.preventScroll, true, 'a new recovery target must allow native focus scrolling');
});

test('a failed student module leaves independent controls working and permits an explicit retry', async t => {
  const b = await browser(t, { failedModule: true, layoutFailureFixture: true });
  const root = b.get('integrated-host-root');
  const status = root.querySelector('[role="status"]');
  assert.ok(status, 'a failed module must display an error status');
  assert.match(status.textContent, /불러오|표시 확인 불가/);
  assert.equal(b.get('sample-once').getAttribute('aria-disabled'), 'false');
  b.get('sample-once').click(); await flush();
  assert.ok(b.calls.includes('/api/local-pc'));
  assert.ok(b.calls.includes('/api/me')); assert.ok(b.calls.includes('/api/events'));
  assert.equal(b.moduleAttempts.length, 1, 'do not automatically retry a failed module');
  const retry = root.querySelector('.host-loading-actions').querySelector('button');
  retry.focus(); b.setModuleFailure(false); retry.click(); await flush();
  assert.equal(root.querySelector('button')?.textContent, '보고서 선택');
  assert.equal(b.document.activeElement, root.querySelector('button'));
  assert.notEqual(root.querySelector('button').focusOptions?.preventScroll, true, 'module recovery changes the focused control');
  assert.equal(b.moduleAttempts.length, 2);
  assert.notEqual(b.moduleAttempts[0], b.moduleAttempts[1], 'retry a failed evaluated module with a fresh URL');
  assert.doesNotMatch(root.textContent, /PRIVATE_MODULE_LOAD_DETAIL/);
});

test('a timed-out student module cannot replace a later explicit retry', async t => {
  const b = await browser(t, { pendingModule: true, layoutFailureFixture: true });
  assert.equal(b.moduleAttempts.length, 1);
  const timer = [...b.timers].find(([, value]) => value.type === 'timeout' && value.delay === 12000);
  assert.ok(timer, 'student module loading must have a bounded wait');
  b.timers.delete(timer[0]); timer[1].fn(); await flush();
  const root = b.get('integrated-host-root');
  const retry = root.querySelector('.host-loading-actions').querySelector('button');
  assert.ok(retry);
  retry.focus(); retry.click(); retry.click(); await flush();
  assert.equal(b.moduleAttempts.length, 2, 'an in-flight retry must not be duplicated');
  assert.equal(retry.getAttribute('aria-disabled'), 'true');
  assert.equal(b.document.activeElement, retry, 'loading must not discard keyboard focus');
  b.moduleWaiters[1].resolve({ hostPanel: b.hostPanel }); await flush();
  assert.equal(root.querySelector('button')?.textContent, '보고서 선택');
  assert.equal(b.document.activeElement, root.querySelector('button'));
  b.moduleWaiters[0].reject(Error('PRIVATE_LATE_FAILURE')); await flush();
  assert.equal(root.querySelector('button')?.textContent, '보고서 선택');
  assert.doesNotMatch(root.textContent, /PRIVATE_LATE_FAILURE/);
});

test('a student module retry does not steal focus after the user moves elsewhere', async t => {
  const b = await browser(t, { failedModule: true, layoutFailureFixture: true });
  const retry = b.get('integrated-host-root').querySelector('.host-loading-actions').querySelector('button');
  retry.focus(); b.setModuleFailure(false); b.setModulePending(true); retry.click(); await flush();
  const outside = b.get('sample-once'); outside.focus();
  b.moduleWaiters[0].resolve({ hostPanel: b.hostPanel }); await flush();
  assert.equal(b.get('integrated-host-root').querySelector('button')?.textContent, '보고서 선택');
  assert.equal(b.document.activeElement, outside);
  assert.equal(b.get('integrated-host-root').querySelector('button').focusOptions, undefined);
});

test('student module retries stop at the bounded path limit and explain recovery', async t => {
  const b = await browser(t, { failedModule: true, layoutFailureFixture: true });
  const root = b.get('integrated-host-root');
  for (let i = 0; i < 7; i++) {
    const retry = root.querySelector('.host-loading-actions').querySelector('button');
    retry.focus(); retry.click(); await flush();
  }
  assert.equal(b.moduleAttempts.length, 8);
  assert.deepEqual(b.moduleAttempts.slice(1), Array.from({length:7}, (_, i) => `/student/extension-retry-${i + 2}.mjs`));
  assert.match(root.querySelector('[role="status"]').textContent, /새로고침/);
  assert.equal(root.querySelector('.host-loading-actions').querySelector('button').disabled, true);
  const notice = root.querySelector('[role="status"]');
  assert.equal(b.document.activeElement, notice);
  assert.notEqual(notice.focusOptions?.preventScroll, true, 'the final status is a new focus destination');
});

test('pagehide interrupts a pending student module without an automatic BFCache retry', async t => {
  const b = await browser(t, { pendingModule: true, layoutFailureFixture: true });
  b.window.handlers.get('pagehide')?.({ persisted: true }); await flush();
  const root = b.get('integrated-host-root');
  const retry = root.querySelector('.host-loading-actions').querySelector('button');
  assert.ok(retry);
  b.window.handlers.get('pageshow')?.({ persisted: true }); await flush();
  assert.equal(b.moduleAttempts.length, 1);
  b.setModulePending(false); retry.click(); await flush();
  assert.equal(b.moduleAttempts.length, 2);
  assert.notEqual(b.moduleAttempts[0], b.moduleAttempts[1]);
  assert.equal(root.querySelector('button')?.textContent, '보고서 선택');
  b.moduleWaiters[0].resolve({ hostPanel: b.hostPanel }); await flush();
  assert.equal(root.querySelector('button')?.textContent, '보고서 선택');
});

test('a host redraw failure preserves details and permits native focus scrolling during error and recovery', async t => {
  const b = await browser(t, { layoutFailureFixture: true });
  const root = b.get('integrated-host-root'), report = b.get('host-report-content');
  const button = root.querySelector('button'), details = report.querySelector('details');
  assert.ok(button); assert.ok(details);
  details.open = true; details.querySelector('summary').focus(); b.setPanelFailure(true);
  vm.runInContext('hostState.hostRedraw()', b.context);
  const actions = root.querySelector('.host-loading-actions'), retry = actions?.querySelector('button');
  assert.ok(retry);
  assert.equal(actions.getAttribute('aria-hidden'), null);
  assert.equal(b.document.activeElement, retry);
  assert.match(root.querySelector('[role="status"]').textContent, /확인 불가/);
  const retrySuppressedScroll = retry.focusOptions?.preventScroll === true;
  b.setPanelFailure(false); retry.click(); await flush();
  assert.equal(report.querySelector('details')?.open, true);
  const restored = report.querySelector('summary');
  assert.equal(b.document.activeElement, restored);
  assert.deepEqual([retrySuppressedScroll, restored.focusOptions?.preventScroll === true], [false, false],
    'retry and the saved summary are different current focus destinations in both directions');
});

test('ordinary host replacement and redraw preserve equivalent focus without scrolling', async t => {
  const b = await browser(t, { layoutFailureFixture: true });
  const report = b.get('host-report-content'), previous = report.querySelector('summary');
  report.querySelector('details').open = true; previous.focus();
  vm.runInContext("renderHostObservation('demo');", b.context);
  const restored = report.querySelector('summary');
  assert.notEqual(restored, previous);
  assert.equal(b.document.activeElement, restored);
  assert.equal(restored.focusOptions?.preventScroll, true);
  assert.equal(report.querySelector('details').open, true);
  vm.runInContext('hostState.hostRedraw();', b.context);
  assert.equal(b.document.activeElement, restored);
  assert.equal(restored.focusOptions?.preventScroll, true);
});

test('host failure and recovery do not steal an independent user focus destination', async t => {
  const b = await browser(t, { layoutFailureFixture: true });
  const outside = b.get('sample-once'); outside.focus(); b.setPanelFailure(true);
  vm.runInContext('hostState.hostRedraw();', b.context);
  const retry = b.get('integrated-host-root').querySelector('button');
  assert.equal(b.document.activeElement, outside);
  assert.equal(retry.focusOptions, undefined);
  b.setPanelFailure(false); retry.click(); await flush();
  assert.equal(b.document.activeElement, outside);
  assert.equal(b.get('integrated-host-root').querySelector('button').focusOptions, undefined);
  assert.equal(b.get('host-report-content').querySelector('summary').focusOptions, undefined);
});


async function selectSyntheticHostReport(b) {
  const report = await collectHostObservation({
    platform: 'win32', clock: () => Date.now(), networkInterfaces: () => ({}), dnsServers: () => [],
    run: async (_path, args) => args.at(-1).includes('Get-NetFirewallProfile')
      ? JSON.stringify({ profiles: ['Domain', 'Private', 'Public'].map(Name => ({
        Name, Enabled: true, DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow',
      })) })
      : JSON.stringify({ System: { status: 'ok', warning: 1, error: 0 }, Application: { status: 'ok', warning: 2, error: 0 } }),
  });
  const value = JSON.stringify(report), input = b.get('integrated-host-root').querySelector('input');
  input.files = [{ size: Buffer.byteLength(value), text: async () => value }];
  await input.handlers.get('change')(); await flush();
}

test('partial host redraw failure restores removed focus and retains disclosure recovery', async t => {
  const b = await browser(t, { layoutFailureFixture: true, actualHost: true });
  await selectSyntheticHostReport(b);
  const report = b.get('host-report-content'), details = report.querySelector('details');
  details.open = true;
  const summary = details.querySelector('summary'); summary.focus();
  const create = b.document.createElement; let failed = false;
  b.document.createElement = tag => {
    if (tag === 'details' && !failed) {
      failed = true; assert.equal(summary.isConnected, false);
      throw Error('ordinary partial renderer failure');
    }
    return create(tag);
  };
  vm.runInContext('hostState.hostRedraw()', b.context); b.document.createElement = create;
  const retry = b.get('integrated-host-root').querySelector('button');
  assert.equal(failed, true);
  assert.equal(b.document.activeElement === retry, true, 'removed host focus belongs to this rendering attempt');
  assert.notEqual(retry.focusOptions?.preventScroll, true);
  retry.click(); await flush();
  assert.equal(report.querySelector('details').open, true);
  assert.equal(b.document.activeElement === report.querySelector('summary'), true);
  assert.notEqual(b.document.activeElement.focusOptions?.preventScroll, true);
});

test('partial host panel replacement restores focus after report content was removed', async t => {
  const b = await browser(t, { layoutFailureFixture: true, actualHost: true });
  await selectSyntheticHostReport(b);
  const summary = b.get('host-report-content').querySelector('summary'); summary.focus();
  const root = b.get('integrated-host-root'), replace = root.replaceChildren; let failed = false;
  root.replaceChildren = function (...children) {
    if (!failed) {
      failed = true; assert.equal(summary.isConnected, false);
      throw Error('ordinary partial panel replacement failure');
    }
    return replace.apply(this, children);
  };
  vm.runInContext("renderHostObservation('demo')", b.context); root.replaceChildren = replace;
  await flush();
  const retry = root.querySelector('button');
  assert.equal(failed, true);
  assert.equal(b.document.activeElement === retry, true);
  assert.notEqual(retry.focusOptions?.preventScroll, true);
});

test('partial host redraw failure leaves an independent live focus destination alone', async t => {
  const b = await browser(t, { layoutFailureFixture: true, actualHost: true });
  await selectSyntheticHostReport(b);
  const outside = b.get('sample-once'); outside.focus();
  const create = b.document.createElement; let failed = false;
  b.document.createElement = tag => {
    if (tag === 'details' && !failed) { failed = true; throw Error('ordinary partial renderer failure'); }
    return create(tag);
  };
  vm.runInContext('hostState.hostRedraw()', b.context); b.document.createElement = create;
  assert.equal(failed, true);
  assert.equal(b.document.activeElement === outside, true);
  assert.equal(b.get('integrated-host-root').querySelector('button').focusOptions, undefined);
});

test('host retry does not inherit focus ownership from an older failed summary', async t => {
  const b = await browser(t, { layoutFailureFixture: true, actualHost: true });
  await selectSyntheticHostReport(b);
  b.get('host-report-content').querySelector('summary').focus(); b.setPanelFailure(true);
  vm.runInContext('hostState.hostRedraw()', b.context);
  const retry = b.get('integrated-host-root').querySelector('button');
  const outside = b.get('sample-once'); outside.focus(); outside.blur();
  retry.click(); await flush();
  assert.equal(b.document.activeElement === b.document.body, true);
  assert.equal(b.get('integrated-host-root').querySelector('button').focusOptions, undefined);
});

test('actual host redraw restores equivalent summary focus with preventScroll', async t => {
  const b = await browser(t, { actualHost: true });
  await selectSyntheticHostReport(b);
  const report = b.get('host-report-content'), previous = report.querySelector('summary');
  report.querySelector('details').open = true; previous.focus();
  vm.runInContext('hostState.hostRedraw()', b.context);
  const current = report.querySelector('summary');
  assert.equal(current === previous, false);
  assert.equal(b.document.activeElement === current, true);
  assert.equal(current.focusOptions?.preventScroll, true);
  assert.equal(report.querySelector('details').open, true);
});

test('bounded history repaint notices a same-time gap without repainting unchanged rows', async t => {
  const b = await browser(t);
  vm.runInContext('history=Array.from({length:120},(_,i)=>({time:Date.now()-120000+i*1000,cpu:30,memory:50,metrics:{cpu:{status:"ok",value:30,unit:"%"},memory:{status:"ok",value:50,unit:"%"},disk:{status:"ok",value:1,unit:"GiB"}}}));renderMeasurementRecords();', b.context);
  const before = b.get('measurement-body').children[0];
  vm.runInContext('renderMeasurementRecords();', b.context);
  assert.equal(b.get('measurement-body').children[0], before, 'unchanged rows retain their DOM');
  vm.runInContext('history=appendGap(history,history.at(-1).time);renderMeasurementRecords();', b.context);
  assert.match(b.get('measurement-body').children[0].textContent, /관측 중단\/실패 구간/);
});

test('measurement rows retain labeled values, per-sensor timestamps and explicit gap cells', async t => {
  const b = await browser(t);
  const data = sample();
  data.data.metrics.disk = { status: 'unavailable', measuredAt: data.data.checkedAt, reason: 'DISK_READ_FAILED' };
  b.context.tableSample = data.data;
  vm.runInContext('history=[{time:Date.parse(tableSample.checkedAt),metrics:tableSample.metrics}];renderMeasurementRecords()', b.context);
  const row = b.get('measurement-body').children[0];
  assert.equal(row.getAttribute('role'), 'row');
  assert.deepEqual(row.children.map(cell => cell.children[0].textContent), ['기록 시각', 'CPU', '메모리', '디스크', '출처']);
  for (const cell of row.children) {
    assert.equal(cell.getAttribute('role'), 'cell');
    assert.equal(cell.children[0].getAttribute('aria-hidden'), 'true');
  }
  assert.equal(row.children[0].querySelector('time').dateTime, data.data.checkedAt);
  assert.match(row.children[3].textContent, /확인 불가.*조회 시도/u);
  assert.equal(row.children[3].querySelector('time').dateTime, data.data.checkedAt);
  vm.runInContext('history=appendGap(history,Date.parse(tableSample.checkedAt)+1);renderMeasurementRecords()', b.context);
  const gap = b.get('measurement-body').children[0];
  assert.equal(gap.children.length, 2);
  assert.equal(gap.children[1].colSpan, 4);
  assert.equal(gap.children[1].getAttribute('role'), 'cell');
});

test('explicit Stop creates a missing-data boundary before a subsequent one-shot', async t => {
  const b = await browser(t);
  vm.runInContext('history=[{time:Date.now()-5000,cpu:20,memory:50}];observing=true;stopObserving();', b.context);
  assert.equal(vm.runInContext('history.at(-1).cpu', b.context), null);
  vm.runInContext('history=appendSample(history,{status:"ok",checkedAt:new Date(Date.now()+1).toISOString(),metrics:{cpu:{status:"ok",value:30,measuredAt:new Date().toISOString()},memory:{status:"ok",value:50,measuredAt:new Date().toISOString()}}},Date.now()+1);', b.context);
  assert.equal(vm.runInContext('trendSummary(history)', b.context), null);
});

test('download failures show next steps without discarding records or throwing into the UI', async t => {
  const b = await browser(t, { blockedDownload: true });
  vm.runInContext('history=[{time:Date.now(),cpu:null,memory:null}];renderMeasurementRecords();', b.context);
  const count = b.get('measurement-note').textContent, button = b.get('export-measurements');
  button.focus();
  assert.doesNotThrow(() => button.click());
  assert.match(b.get('measurement-export-status').textContent, /확인 불가/);
  assert.doesNotMatch(b.get('measurement-export-status').textContent, /PRIVATE_DOWNLOAD_DETAIL/);
  assert.equal(b.get('measurement-note').textContent, count);
  assert.equal(b.document.activeElement, button, 'save feedback must preserve the initiating keyboard focus');
  assert.equal(vm.runInContext('history.length', b.context), 1);
});

test('measurement export feedback has a persistent live status separate from the changing count', async () => {
  const html = await readFile(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  const status = html.match(/<p\b[^>]*\bid="measurement-export-status"[^>]*>/u)?.[0];
  const count = html.match(/<p\b[^>]*\bid="measurement-note"[^>]*>/u)?.[0];
  assert.ok(status, 'the live region must exist before a download outcome arrives');
  assert.match(status, /\brole="status"/u);
  assert.match(status, /\baria-live="polite"/u);
  assert.doesNotMatch(status, /\bhidden(?:\s|=|>)/u);
  assert.ok(count);
  assert.doesNotMatch(count, /\baria-live=|\brole="(?:status|alert|log)"/u);
});

test('measurement download request feedback survives count redraws without claiming the file was saved', async t => {
  const b = await browser(t);
  vm.runInContext('history=[{time:Date.now(),cpu:null,memory:null}];renderMeasurementRecords();', b.context);
  const button = b.get('export-measurements'), status = b.get('measurement-export-status');
  button.focus(); button.click();
  const message = status.textContent;
  assert.match(message, /JSON 저장을 요청했습니다.*다운로드 결과를 확인/u);
  assert.equal(b.document.activeElement, button);
  assert.equal(b.document.body.querySelectorAll('a[href]').some(anchor => Boolean(anchor.download)), false,
    'the temporary download anchor is removed while the page controls remain mounted');
  vm.runInContext('history=appendGap(history,Date.now()+1);renderMeasurementRecords();', b.context);
  assert.equal(b.get('measurement-export-status'), status);
  assert.equal(status.textContent, message, 'routine record-count updates must not erase the download outcome');
});

test('expired measurement records explain missing export data in the result status', async t => {
  const b = await browser(t);
  vm.runInContext('history=[{time:Date.now()-600001,cpu:null,memory:null}];renderMeasurementRecords();', b.context);
  const count = b.get('measurement-note').textContent, button = b.get('export-measurements');
  button.focus(); button.click();
  assert.match(b.get('measurement-export-status').textContent, /저장할 최근 10분 기록이 없습니다/u);
  assert.equal(b.get('measurement-note').textContent, count);
  assert.equal(b.document.activeElement, button);
  assert.equal(b.document.body.querySelectorAll('a[href]').some(anchor => Boolean(anchor.download)), false);
});

test('unchanged polite status text is not rewritten on every UI tick', async t => {
  const b = await browser(t);
  const el = b.get('sdp-policy-detail'), count = el.writes;
  vm.runInContext('showSecurity();showSecurity();', b.context);
  assert.equal(el.writes, count);
});

test('hidden tab pauses repaint timers and restoration never polls or resumes sampling', async t => {
  const b = await browser(t);
  const calls = b.calls.length;
  b.document.hidden = true; b.document.handlers.get('visibilitychange')?.();
  assert.equal([...b.timers.values()].filter(timer => timer.type === 'interval').length, 0);
  b.document.hidden = false; b.document.handlers.get('visibilitychange')?.(); await flush();
  assert.equal([...b.timers.values()].filter(timer => timer.type === 'interval').length, 1);
  assert.equal(b.calls.length, calls);
  assert.equal(b.get('start').getAttribute('aria-disabled'), 'false');
});

test('malformed JSON and invalid UTF-8 are response-format failures, not network outages', async () => {
  for (const body of ['{incomplete', new Uint8Array([0xff])]) {
    await assert.rejects(model.requestDashboardJson('/api/events', {
      fetchImpl: async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
    }), /RESPONSE_CONTRACT_INVALID/);
  }
});

test('DEMO provenance must not hide a failed policy read', async t => {
  const b = await browser(t);
  vm.runInContext("latestSecurity={status:'unavailable',mode:'demo',checkedAt:new Date().toISOString(),reason:'SOURCE_TIME_UNVERIFIED'};showSecurity();", b.context);
  assert.match(b.get('sdp-policy-detail').textContent, /DEMO/);
  assert.match(b.get('sdp-policy-detail').textContent, /확인 불가/);
});

test('event freshness and DEMO provenance survive repaint and pending refresh', async t => {
  const b = await browser(t);
  vm.runInContext("latestEvents={status:'ok',mode:'demo',checkedAt:new Date(Date.now()-60000).toISOString(),events:[],total:null};redrawEvents();", b.context);
  assert.match(b.get('events-origin').textContent, /DEMO.*조회 오래됨/);
  assert.match(b.get('events-note').textContent, /조회 오래됨.*과거 기록/);
  const rows = b.get('events-body').children[0];
  vm.runInContext("latestEvents.checkedAt=new Date(Date.now()+60000).toISOString();repaintFreshness();", b.context);
  assert.match(b.get('events-origin').textContent, /DEMO.*조회 시각 확인 불가/);
  assert.match(b.get('events-note').textContent, /조회 시각 확인 불가.*수동 재조회/);
  assert.equal(b.get('events-body').children[0], rows, 'freshness repaint does not replace rows');
  vm.runInContext("securityPending.events=true;redrawEvents();repaintFreshness();", b.context);
  assert.match(b.get('events-origin').textContent, /조회 중.*이전 예제 DEMO/);
  assert.match(b.get('events-note').textContent, /이전 예제 DEMO/);
});

test('all unavailable PC sensors stop sampling and never announce successful measurement', async t => {
  const b = await browser(t);
  vm.runInContext("fetchJson=async path=>({ok:true,data:{schema:'claire.local-pc.v1',scope:'local-machine',checkedAt:new Date().toISOString(),metrics:{}}});", b.context);
  b.get('start').click(); await flush();
  assert.match(b.get('page-notice').textContent, /측정 실패.*유효한 실측값 없음/);
  assert.equal(b.get('live-state').textContent, '측정 실패 · 다시 측정 필요');
  assert.equal(b.get('cpu-value').textContent, '확인 불가');
  assert.equal(b.get('start').getAttribute('aria-disabled'), 'false');
  assert.equal([...b.timers.values()].some(timer => timer.type === 'timeout'), false);
});

test('separate SDP transport failures retain their actual local causes and no raw exception text', async t => {
  const b = await browser(t, { transportFailure: true });
  await flush();
  assert.match(b.get('sdp-policy-detail').textContent, /SDP 연결 확인 불가.*로컬 서버에 접속할 수 없/);
  assert.match(b.get('events-body').textContent, /HTTP 응답의 형식을 검증할 수 없습니다/);
  assert.doesNotMatch(b.get('sdp-policy-detail').textContent, /private synthetic detail/);
  assert.match(b.get('events-origin').textContent, /SDP 연결 확인 불가/);
});
test('stop preserves a visibly historical trend without changing the current-segment contract', async t => {
  const b = await browser(t);
  vm.runInContext('history=[{time:Date.now()-10000,cpu:10,memory:20},{time:Date.now()-5000,cpu:60,memory:40}];observing=true;stopObserving();', b.context);
  assert.equal(vm.runInContext('trendSummary(history)', b.context), null);
  assert.match(b.get('trend-headline').textContent, /완료 구간/);
  assert.match(b.get('trend-copy').textContent, /현재 추이가 아닙니다/);
});

test('disk-only partial failure closes the monitoring interval but retains the successful paired sample', async t => {
  const b = await browser(t);
  vm.runInContext(`history=[{time:Date.now()-5000,cpu:10,memory:20}];
    fetchJson=async()=>{const now=Date.now(), stamp=new Date(now).toISOString();
      return {ok:true,data:{schema:'claire.local-pc.v1',scope:'local-machine',checkedAt:stamp,metrics:{
        cpu:{status:'ok',value:60,unit:'%',source:'os.cpus',measuredAt:stamp,measuredFrom:new Date(now-400).toISOString(),windowMs:400},
        memory:{status:'ok',value:50,unit:'%',source:'os.totalmem/os.freemem',measuredAt:stamp,usedGiB:4,totalGiB:8},
        disk:{status:'unavailable',value:null,unit:'GiB',source:'fs.statfs',measuredAt:stamp,reason:'DISK_READ_FAILED'}
      }}};}; observing=true; void measureOnce();`, b.context);
  await flush();
  assert.equal(vm.runInContext('observing', b.context), false);
  assert.equal(vm.runInContext('trendSummary(history)', b.context), null);
  assert.equal(vm.runInContext('completedTrendSummary(history).cpuPeak', b.context), 60);
  assert.equal(b.get('cpu-value').textContent, '60.0');
  assert.match(b.get('trend-headline').textContent, /완료 구간/);
});

for (const [attempt, elapsed] of [
  ['initial', 11999], ['initial', 12000], ['initial', 12001],
  ['retry', 11999], ['retry', 12000],
]) {
  test(`student module deadline on ${attempt} accepts only timely completion (${elapsed}ms)`, async t => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const b = await browser(t, { pendingModule: true, layoutFailureFixture: true });
    const root = b.get('integrated-host-root');
    if (attempt === 'retry') {
      b.moduleWaiters[0].reject(Error('synthetic load failure'));
      await flush();
      now += 20000;
      const retry = root.querySelector('.host-loading-actions').querySelector('button');
      retry.focus();
      retry.click();
    }
    // Resolve the import before its queued timeout callback gets to run.
    now += elapsed;
    const panel = t.mock.fn(b.hostPanel);
    b.moduleWaiters.at(-1).resolve({ hostPanel: panel });
    await flush();
    assert.equal(panel.mock.callCount(), elapsed < 12000 ? 1 : 0);
    const button = root.querySelector('button');
    assert.equal(button.textContent, elapsed < 12000 ? '보고서 선택' : '학생 관측 표시 다시 열기');
    assert.equal(b.moduleAttempts.length, attempt === 'retry' ? 2 : 1);
    assert.equal([...b.timers.values()].some(timer => timer.type === 'timeout' && timer.delay === 12000), false);
    assert.equal(b.get('sample-once').getAttribute('aria-disabled'), 'false');
    if (attempt === 'retry') assert.equal(b.document.activeElement, button);
  });
}
