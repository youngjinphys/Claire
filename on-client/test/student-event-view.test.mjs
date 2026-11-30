// Synthetic local UI fixtures only: no OS commands, network requests or real records.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectHostObservation } from '../student/collect-host.mjs';
import { createStudentView, hostPanel, hostHistoryTransition, normalizeHostObservation } from '../student/extension.mjs';

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.attributes = new Map();
    this.listeners = new Map(); this.style = {}; this.dataset = {}; this._text = '';
    this.parentElement = null; this.disabled = false; this.open = false;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node.parentElement) node.parentElement.children = node.parentElement.children.filter(child => child !== node);
      node.parentElement = this; this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentElement = null;
    this.children = []; this._text = ''; this.append(...nodes);
  }
  set textContent(value) { this.replaceChildren(); this._text = String(value); }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  set value(value) { this._value = String(value); }
  get value() { return this._value ?? this.children.find(child => child.tagName === 'OPTION')?.value ?? ''; }
  get isConnected() { return this === globalThis.document?.body || this.parentElement?.isConnected === true; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  dispatch(name) { this.listeners.get(name)?.({ target: this }); }
  focus() { if (this.isConnected && !this.disabled) globalThis.document.activeElement = this; }
  all(predicate) { return [...(predicate(this) ? [this] : []), ...this.children.flatMap(child => child.all(predicate))]; }
}

async function withDocument(run) {
  const previous = globalThis.document, body = new Element('body');
  globalThis.document = { body, activeElement: body, createElement: tag => new Element(tag) };
  try { return await run(); }
  finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
}

const event = (id, appId, kind = 'access', access = 'allowed') => ({
  id, appId, kind, at: '2026-11-30T00:00:00.000Z', summary: 'Synthetic ordinary record',
  evidence: [], rules: [], state: { access, session: 'active', device: 'compliant' }, supportedActions: [],
});
const findId = (root, id) => root.all(node => node.id === id)[0];
const visibleIds = root => root.all(node => node.getAttribute('data-student-event-id') !== null)
  .map(node => node.getAttribute('data-student-event-id'));
function choose(select, label) {
  const option = select.children.find(node => node.tagName === 'OPTION' && node.textContent === label);
  assert.ok(option, 'expected option: ' + label);
  select.value = option.value; select.dispatch('change');
}

test('literal app IDs and absent app IDs remain distinct from the all-events filter', async () => {
  await withDocument(() => {
    const data = [event('event-all', 'all'), event('event-zero', '0'), event('event-notes', 'notes'), event('event-absent', null)];
    const root = createStudentView().renderEvents({ status: 'ok', mode: 'demo', data });
    document.body.append(root);
    const filter = findId(root, 'student-filter-app');
    filter.focus();
    for (const [label, expected] of [['all', 'event-all'], ['0', 'event-zero'], ['notes', 'event-notes'], ['앱 ID 확인 불가', 'event-absent']]) {
      choose(filter, label);
      assert.deepEqual(visibleIds(root), [expected]);
      assert.equal(document.activeElement, filter, 'local filtering must retain keyboard focus');
    }
    choose(filter, '전체');
    assert.deepEqual(new Set(visibleIds(root)), new Set(data.map(row => row.id)));
  });
});

test('combined event filters retain a semantic list item when no records match', async () => {
  await withDocument(() => {
    const root = createStudentView().renderEvents({ status: 'ok', mode: 'demo',
      data: [event('event-access', 'all'), event('event-xdr', 'notes', 'xdr', 'denied')] });
    document.body.append(root);
    choose(findId(root, 'student-filter-kind'), '접속 기록(access)');
    choose(findId(root, 'student-filter-status'), '접속 거부(denied)');
    const list = root.all(node => node.tagName === 'UL' && node.className === 'records')[0];
    assert.deepEqual(visibleIds(root), []);
    assert.equal(list.children.length, 1);
    assert.equal(list.children[0].tagName, 'LI');
    assert.match(list.children[0].textContent, /필터 조건에 맞는 기록이 없습니다/u);
    assert.match(root.all(node => node.getAttribute('role') === 'status')[0].textContent, /표시 중 0건/u);
    choose(findId(root, 'student-filter-status'), '전체');
    assert.deepEqual(visibleIds(root), ['event-access']);
    assert.ok(list.children.every(node => node.tagName === 'LI'));
  });
});

async function windowsReport(time, count) {
  const raw = await collectHostObservation({
    platform: 'win32', clock: () => time, networkInterfaces: () => ({}), dnsServers: () => [],
    run: async (_path, args) => args.at(-1).includes('Get-NetFirewallProfile')
      ? JSON.stringify({ profiles: ['Domain', 'Private', 'Public'].map(Name => ({
        Name, Enabled: true, DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow',
      })) })
      : JSON.stringify({ System: { status: 'ok', warning: count, error: 0 }, Application: { status: 'ok', warning: 0, error: 0 } }),
  });
  return normalizeHostObservation(raw);
}

test('report comparison exposes a live status after dashboard relocation without moving focus', async () => {
  await withDocument(async () => {
    const now = Date.now(), first = await windowsReport(now - 5000, 2), latest = await windowsReport(now, 4);
    let history = hostHistoryTransition([], first, 'a'.repeat(64)).history;
    history = hostHistoryTransition(history, latest, 'b'.repeat(64)).history;
    const root = hostPanel({ pending: false, latest, history, error: null, requestId: 0, loadedAt: new Date(now).toISOString() }, 'disconnected');
    document.body.append(root);
    const details = root.all(node => node.getAttribute('data-host-report-details') !== null)[0];
    const destination = document.createElement('div'); destination.id = 'host-report-content';
    document.body.append(destination); destination.append(details);
    const checkbox = findId(destination, 'student-host-compare-consent');
    const result = destination.all(node => node.tagName === 'P' && node.textContent.startsWith('비교 보류'))[0];
    assert.equal(result.getAttribute('role'), 'status');
    assert.equal(result.getAttribute('aria-live'), 'polite');
    checkbox.focus(); checkbox.checked = true; checkbox.dispatch('change');
    assert.match(result.textContent, /이동 집계 차이: \+2건/u);
    assert.equal(document.activeElement, checkbox);
    checkbox.checked = false; checkbox.dispatch('change');
    assert.match(result.textContent, /^비교 보류/u);
    assert.equal(document.activeElement, checkbox);
  });
});
