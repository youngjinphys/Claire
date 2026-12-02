import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectHostObservation } from '../student/collect-host.mjs';
import { normalizeHostObservation, hostComparison, hostPanel, hostReportQuality, buildClaireHostAggregateEvidence, hostHistoryTransition, createStudentView } from '../student/extension.mjs';

const T = Date.parse('2026-10-31T02:00:00Z');
const networkInterfaces = () => ({ eth0: [{ family: 'IPv6', address: 'fe80::1%eth0', internal: false }] });
const dnsServers = () => ['1.1.1.1'];
const firewallSample = { profiles: [
  { Name: 'Domain', Enabled: true, DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
  { Name: 'Private', Enabled: 'False', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
  { Name: 'Public', Enabled: 'True', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
] };
async function report(platform = 'win32', time = T) {
  return collectHostObservation({ platform, clock: () => time, networkInterfaces, dnsServers, run: async (path, args) => {
    if (args.at(-1).includes('Get-NetFirewallProfile')) return JSON.stringify(firewallSample);
    if (args.at(-1).includes('Get-WinEvent')) return JSON.stringify({
      System: { status: 'ok', warning: 2, error: 1 },
      Application: { status: 'ok', warning: 1, error: 0 },
    });
    if (platform === 'darwin') return 'Firewall is disabled. (State = 0)';
    throw Object.assign(new Error('no service'), { code: 'ENOENT' });
  } });
}

test('a Windows local report displays sourced event counts as OS logs, not attack detections', async () => {
  const original = await report();
  const result = normalizeHostObservation(original, T);
  assert.equal(result.status, 'ok');
  assert.equal(result.network.status, 'ok');
  assert.equal(result.network.interfaces[0].addresses[0].address, 'fe80::1%eth0');
  assert.equal(result.firewall.status, 'ok');
  assert.equal(result.windowsEvents.status, 'ok');
  assert.deepEqual(result.windowsEvents.system, { status: 'ok', warning: 2, error: 1 });
  assert.equal(result.windowsEvents.detection, false);
  assert.ok(result.windowsEvents.source.startsWith('windows:'));
});
test('macOS/Linux clearly say Windows log is not applicable, not zero', async () => {
  for (const platform of ['darwin','linux']) {
    const result = normalizeHostObservation(await report(platform), T);
    assert.equal(result.status, 'ok');
    assert.equal(result.windowsEvents.status, 'not_applicable');
    assert.equal(result.windowsEvents.reason, 'WINDOWS_ONLY');
    assert.equal(result.windowsEvents.system, undefined);
  }
});
test('invalid fields fail independently, retaining valid network and firewall readings', async () => {
  const original = await report();
  const tampered = structuredClone(original);
  tampered.windowsEvents.System = 'injected';
  tampered.windowsEvents.system.warning = -1;
  tampered.firewall.profiles[0].inbound = 'Execute';
  const result = normalizeHostObservation(tampered, T);
  assert.equal(result.status, 'ok');
  assert.equal(result.network.status, 'ok');
  assert.equal(result.firewall.status, 'unavailable');
  assert.equal(result.windowsEvents.system.status, 'unavailable');
  assert.equal(result.windowsEvents.system.warning, null);
  assert.equal(result.windowsEvents.application.status, 'ok');
});
test('report identity and time claims are constrained; forged scheme and future time cannot pass', async () => {
  const original = await report();
  for (const alteration of [
    { schema: 'unrelated' }, { scope: 'whole-physical-pc' },
    { evidence: 'verified-authenticated-proof' }, { readOnly: false },
    { producedAt: new Date(T + 120000).toISOString() },
  ]) assert.equal(normalizeHostObservation({ ...original, ...alteration }, T).status, 'error');
  const stale = normalizeHostObservation({ ...original, producedAt: new Date(T - 2000000).toISOString() }, T);
  assert.equal(stale.status, 'ok');
  assert.equal(stale.network.status, 'unavailable');
});
test('trend compares two real report snapshots with same OS and valid 24h counts only', () => {
  const window = end => ({ windowStart: new Date(end - 86400000).toISOString(), windowEnd: new Date(end).toISOString() });
  const sample = { time: T, platform: 'win32', windowsEventCount: 9, ...window(T) };
  assert.equal(hostComparison([sample]), null);
  assert.equal(hostComparison([sample, { ...sample, time: T + 300000, windowsEventCount: 14, ...window(T + 300000) }]).delta, 5);
  assert.equal(hostComparison([sample, { ...sample, time: T + 300000, platform: 'linux' }]), null);
  assert.equal(hostComparison([sample, { ...sample, time: T + 300000, windowsEventCount: null }]), null);
  assert.equal(hostComparison([sample, { ...sample }]), null);
});

class ElementStub {
  constructor(tag) { this.tagName=tag.toUpperCase(); this._text=''; this.children=[]; this.listeners={}; this.style={}; this.attributes={}; this.files=[]; this.clickCount=0; this.className=''; this.parentElement=null; this.open=false; }
  set textContent(value) { this.replaceChildren(); this._text=String(value); }
  get textContent() { return this._text + this.children.map(child=>child.textContent).join(''); }
  get firstElementChild() { return this.children[0] || null; }
  get isConnected() { return this === globalThis.document?.body || this.parentElement?.isConnected === true; }
  append(...children) { for (const child of children) { if (child.parentElement) child.parentElement.children=child.parentElement.children.filter(item=>item!==child); child.parentElement=this; this.children.push(child); } }
  remove() { if (this.parentElement) this.parentElement.children=this.parentElement.children.filter(child=>child!==this); this.parentElement=null; }
  replaceChildren(...children) {
    if (this.children.some(child=>child.contains(globalThis.document?.activeElement))) globalThis.document.activeElement=globalThis.document.body;
    for (const child of this.children) child.parentElement=null;
    this.children=[]; this._text=''; this.append(...children);
  }
  contains(target) { return target === this || this.children.some(child=>child.contains(target)); }
  focus(options = {}) { this.focusOptions=options; if (this.isConnected && !this.disabled) globalThis.document.activeElement=this; }
  querySelectorAll(selector) {
    return this.findAll(node => node !== this && selector.split(',').some(value => {
      const item = value.trim();
      if (item.startsWith('#')) return node.id === item.slice(1);
      if (item === 'details[open]') return node.tagName === 'DETAILS' && node.open;
      if (item === 'a[href]') return node.tagName === 'A' && Boolean(node.href);
      return node.tagName === item.toUpperCase();
    }));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  setAttribute(key,value) { this.attributes[key]=String(value); }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(name,fn) { (this.listeners[name]??=[]).push(fn); }
  async dispatch(name) { for(const fn of this.listeners[name]||[]) await fn(); }
  click() { this.clickCount++; return this.dispatch('click'); }
  find(predicate) { if(predicate(this)) return this; for(const child of this.children) { const match=child.find?.(predicate);if(match) return match; } return null; }
  findAll(predicate) { return [...(predicate(this)?[this]:[]),...this.children.flatMap(x=>x.findAll?.(predicate)||[])]; }
}

async function withDocument(fn) {
  const previous = globalThis.document;
  const body = new ElementStub('body');
  globalThis.document = { createElement: tag => new ElementStub(tag), body, activeElement: body };
  try { return await fn(); } finally { if (previous === undefined) delete globalThis.document; else globalThis.document=previous; }
}
test('student cards retain four statuses, keyboard-native reload button, and no prior sample before selecting a file', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state, 'disconnected');
    assert.equal(root.findAll(el=>el.getAttribute('data-host-card')!=null).length, 4);
    assert.match(root.textContent, /SDP 미연결/);
    assert.match(root.textContent, /침해나 공격 탐지 결과가 아닙니다/);
    assert.match(root.textContent, /미조회/);
    const button = root.find(el=>el.tagName==='BUTTON');
    const input = root.find(el=>el.tagName==='INPUT');
    assert.equal(button.type,'button');
    assert.ok(button.getAttribute('aria-label').includes('다시 조회'));
    assert.equal(input.type,'file');
    await button.click();
    assert.equal(input.clickCount,1);
  });
});
test('local JSON selection displays real values and per-item timestamps without replacing SDP status', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root=hostPanel(state,'disconnected');
    const input=root.find(el=>el.tagName==='INPUT');
    const value=JSON.stringify(await report('win32', Date.now()));
    input.files=[{size:Buffer.byteLength(value),text:async()=>value}];
    await input.dispatch('change');
    assert.equal(state.pending,false);
    assert.equal(state.error,null);
    assert.equal(state.history.length,1);
    assert.equal(state.latest.windowsEvents.system.warning,2);
    assert.match(root.textContent,/SDP 미연결/);
    assert.match(root.textContent,/4건 \/ 24시간/);
    assert.match(root.textContent,/사용자 선택 파일/);
    assert.match(root.textContent,/수집/);
    assert.match(root.textContent,/침해나 공격 탐지 결과가 아닙니다/);
    assert.equal(root.getAttribute('aria-busy'),'false');
  });
});
test('invalid re-selected file removes formerly displayed current values and shows next action', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state,'demo');
    const input = root.find(el=>el.tagName==='INPUT');
    const value = JSON.stringify(await report('win32',Date.now()));
    input.files=[{size:value.length,text:async()=>value}];
    await input.dispatch('change');
    assert.equal(state.latest?.status,'ok');
    input.files=[{size:99,text:async()=>'{bad-json'}];
    await input.dispatch('change');
    assert.equal(state.latest,null);
    assert.match(root.textContent,/확인 불가/);
    assert.match(root.textContent,/새 보고서/);
    assert.match(root.textContent,/예제 DEMO/);
  });
});
test('oversized selected local report is never read or displayed', async () => {
  await withDocument(async () => {
    const state={pending:false,latest:null,history:[],error:null,requestId:0};
    const root=hostPanel(state,'unknown');
    const input=root.find(el=>el.tagName==='INPUT');
    let read=false;
    input.files=[{size:300000,text:async()=>{read=true;return '{}'}}];
    await input.dispatch('change');
    assert.equal(read,false);
    assert.equal(state.latest,null);
    assert.equal(state.error,'REPORT_TOO_LARGE');
  });
});

test('unreadable selected files report file access failure rather than incorrect measurement', async () => {
  await withDocument(async () => {
    const state={pending:false,latest:null,history:[],error:null,requestId:0};
    const root=hostPanel(state,'disconnected');
    const input=root.find(el=>el.tagName==='INPUT');
    input.files=[{size:128,text:async()=>{throw Error('file reader denied')}}];
    await input.dispatch('change');
    assert.equal(state.error,'FILE_READ_FAILED');
    assert.equal(state.latest,null);
    assert.match(root.textContent,/파일을 읽지 못했습니다/);
  });
});

test('OBS-inspired quality distinguishes per-source coverage, non-Windows and freshness', async () => {
  const windows = normalizeHostObservation(await report('win32', T), T);
  const now = hostReportQuality(windows, T + 1000);
  assert.equal(now.freshness, 'recent');
  assert.equal(now.coverage, 'observed');
  assert.equal(now.observedFeeds, 3);
  assert.equal(now.applicableFeeds, 3);
  assert.equal(now.feeds.windowsEvents.measuredAt, windows.windowsEvents.measuredAt);
  assert.match(now.authenticity, /unsigned/);
  const delayed = hostReportQuality(windows, T + 16 * 60_000);
  assert.equal(delayed.freshness, 'stale');
  assert.equal(delayed.coverage, 'unverifiable');
  const future = hostReportQuality(windows, T - 15_000);
  assert.equal(future.freshness, 'clock_skew');
  assert.equal(future.coverage, 'unverifiable');
  const linux = normalizeHostObservation(await report('linux', T), T);
  const quality = hostReportQuality(linux, T);
  assert.equal(quality.feeds.windowsEvents.state, 'not_applicable');
  assert.equal(quality.applicableFeeds, 2);
  assert.notEqual(quality.coverage, 'observed');
  assert.equal(hostReportQuality({ status: 'error' }).coverage, 'unavailable');
});

test('old local report never displays green present-tense PC status while retaining historical details', async () => {
  await withDocument(async () => {
    const producedAt = Date.now() - 16 * 60_000;
    const latest = normalizeHostObservation(await report('win32', producedAt), Date.now());
    assert.equal(latest.status, 'ok');
    const state = { pending: false, latest, history: [], error: null, requestId: 0 };
    const root = hostPanel(state, 'disconnected');
    const cards = root.findAll(el => el.getAttribute('data-host-card') !== undefined);
    assert.equal(cards.length, 4);
    for (const card of cards.slice(0, 3)) {
      assert.match(card.textContent, /확인 불가.*오래된 보고서/);
      assert.doesNotMatch(card.textContent, /실시간 정상/);
    }
    assert.match(cards[3].textContent, /SDP 미연결/);
    assert.match(root.textContent, /출처 범위.*최신성 검증 불가/);
    assert.match(root.textContent, /원천별 관측 상태/);
    assert.match(root.textContent, /원천 시각/);
    assert.match(root.textContent, /파일 원본 미인증/);
    assert.match(root.textContent, /현재 상태로 해석하지 마세요/);
  });
});

test('OBS-style Claire export contains only counts and provenance, never local addresses or DNS values', async () => {
  const observed = normalizeHostObservation(await report('win32', T), T);
  const evidence = buildClaireHostAggregateEvidence(observed, new Date(T + 30_000).toISOString());
  assert.equal(evidence.schema, 'claire.host-aggregate-evidence.v1');
  assert.equal(evidence.provenance.authenticity, 'unsigned-user-download-not-host-attestation');
  assert.equal(evidence.provenance.freshness, 'recent');
  assert.equal(evidence.measurements.networkInterfaces.value, 1);
  assert.equal(evidence.measurements.dnsServers.value, 1);
  assert.equal(evidence.measurements.windowsSystemWarnings.value, 2);
  assert.equal(evidence.measurements.windowsApplicationErrors.value, 0);
  const json = JSON.stringify(evidence);
  for (const confidential of ['fe80::1', '1.1.1.1', 'eth0', 'interfaces":[', 'dns":[', 'MAC', 'username', 'sessionId']) {
    assert.equal(json.includes(confidential), false, confidential);
  }
  assert.equal(Object.hasOwn(evidence, 'network'), false);
  assert.equal(Object.hasOwn(evidence, 'firewall'), false);
});

test('stale, future-skew and non-Windows host evidence remain explicitly bounded', async () => {
  const win = normalizeHostObservation(await report('win32', T), T);
  const stale = buildClaireHostAggregateEvidence(win, new Date(T + 17 * 60_000).toISOString());
  assert.equal(stale.provenance.freshness, 'stale');
  assert.equal(stale.provenance.coverage, 'unverifiable');
  const skew = buildClaireHostAggregateEvidence(win, new Date(T - 10_000).toISOString());
  assert.equal(skew.provenance.freshness, 'clock_skew');
  const mac = normalizeHostObservation(await report('darwin', T), T);
  const other = buildClaireHostAggregateEvidence(mac, new Date(T + 30_000).toISOString());
  assert.equal(other.measurements.windowsSystemErrors.status, 'not_applicable');
  assert.equal(other.measurements.windowsSystemErrors.value, null);
  assert.throws(() => buildClaireHostAggregateEvidence(win, 'not-iso'), /HOST_EVIDENCE_INPUT_INVALID/);
});

test('Claire export is user-initiated; before selecting a report the button is disabled', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state, 'disconnected');
    const button = root.find(el => el.tagName === 'BUTTON' && el.textContent.includes('주소·식별자 제외 집계'));
    assert.ok(button);
    assert.equal(button.disabled, true);
    const selected = JSON.stringify(await report('win32', Date.now()));
    const input = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
    input.files = [{ size:Buffer.byteLength(selected), text:async()=>selected }];
    await input.dispatch('change');
    assert.equal(button.disabled, false);
    assert.match(button.getAttribute('aria-label'), /식별자 없는/);
  });
});

test('aggregate export fails closed on forged source labels and never copies unknown reason text', async () => {
  const trusted = normalizeHostObservation(await report('win32', T), T);
  const tampered = structuredClone(trusted);
  tampered.network.source = 'private-address-secret';
  tampered.windowsEvents.reason = 'SENSITIVE_PAYLOAD';
  const output = buildClaireHostAggregateEvidence(tampered, new Date(T + 30_000).toISOString());
  assert.equal(output.sourceStatus.network.state, 'unavailable');
  assert.equal(output.provenance.coverage, 'partial');
  assert.equal(output.provenance.observedFeeds, 2);
  assert.equal(output.measurements.networkInterfaces.value, null);
  const json = JSON.stringify(output);
  assert.doesNotMatch(json, /private-address-secret|SENSITIVE_PAYLOAD/);
})

test('local report rejects non-IP interface and DNS strings instead of displaying fake network addresses', async () => {
  const original = await report('win32', T);
  for (const address of ['999.999.999.999', '127.0.0.999', '1.2.3.04', '2001:db8:::1']) {
    const changed = structuredClone(original);
    changed.network.interfaces[0].addresses[0].address = address;
    const result = normalizeHostObservation(changed, T).network;
    assert.equal(result.status, 'partial', address);
    assert.equal(result.parts.interfaces.status, 'unavailable');
    assert.equal(result.parts.dns.status, 'ok');
    assert.deepEqual(result.interfaces, []);
  }
  for (const resolver of ['bad:ipv6', '999.999.999.999', '[::1]:70000']) {
    const changed = structuredClone(original);
    changed.network.dns = [resolver];
    const result = normalizeHostObservation(changed, T).network;
    assert.equal(result.status, 'partial', resolver);
    assert.equal(result.parts.dns.status, 'unavailable');
    assert.equal(result.parts.interfaces.status, 'ok');
    assert.deepEqual(result.dns, []);
  }
  for (const resolver of ['127.0.0.1', '127.0.0.1:5353', '::1', '[::1]:5353']) {
    const changed = structuredClone(original);
    changed.network.dns = [resolver];
    assert.equal(normalizeHostObservation(changed, T).network.status, 'ok', resolver);
  }
  assert.equal(normalizeHostObservation(original, T).network.status, 'ok', 'existing scoped IPv6 remains supported');
});

test('Windows event envelope cannot claim success when System/Application results contradict it', async () => {
  const original = await report('win32', T);
  for (const status of ['partial', 'unavailable', 'not_applicable']) {
    const changed = structuredClone(original);
    changed.windowsEvents.status = status;
    const result = normalizeHostObservation(changed, T);
    assert.equal(result.windowsEvents.status, 'unavailable');
    assert.equal(result.windowsEvents.reason, 'EVENT_RESPONSE_INVALID');
    assert.equal(result.windowsEvents.system, undefined, 'contradictory totals must not be used');
  }
  const partial = structuredClone(original);
  partial.windowsEvents.system = { status: 'partial', reason: 'EVENT_LIMIT_EXCEEDED', warning: null, error: null };
  partial.windowsEvents.status = 'partial';
  const valid = normalizeHostObservation(partial, T);
  assert.equal(valid.windowsEvents.status, 'partial');
  assert.equal(valid.windowsEvents.system.warning, null);
  assert.equal(valid.windowsEvents.application.warning, 1);
  // Even when the outer file incorrectly claims success, preserve a separately
  // validated Application log and reject only the affected System fields.
  const inconsistent = structuredClone(original);
  inconsistent.windowsEvents.system.warning = -1;
  const degraded = normalizeHostObservation(inconsistent, T).windowsEvents;
  assert.equal(degraded.status, 'partial');
  assert.equal(degraded.reason, 'EVENT_RESPONSE_INVALID');
  assert.equal(degraded.system.status, 'unavailable');
  assert.equal(degraded.application.warning, 1);
});

test('Linux firewall reports reject duplicated and impossible management backend states', async () => {
  const original = await report('linux', T);
  const partial = structuredClone(original);
  partial.firewall = { status: 'partial', reason: 'OTHER_BACKEND_UNVERIFIED',
    measuredAt: original.firewall.measuredAt, source: 'linux:firewalld+ufw',
    backends: [{ backend: 'linux:firewall-cmd(--state)', state: 'running' }] };
  assert.equal(normalizeHostObservation(partial, T).firewall.status, 'partial');
  for (const change of [
    { ...partial.firewall, status: 'ok', reason: null },
    { ...partial.firewall, backends: [{ backend: 'linux:ufw(status)', state: 'running' }] },
    { ...partial.firewall, reason: null },
    { ...partial.firewall, status: 'ok', reason: null, backends: [
      { backend: 'linux:ufw(status)', state: 'enabled' }, { backend: 'linux:ufw(status)', state: 'disabled' }] },
  ]) {
    const altered = structuredClone(original);
    altered.firewall = change;
    assert.equal(normalizeHostObservation(altered, T).firewall.status, 'unavailable');
  }
});

test('selected local report stays pending and latest mounted student panel receives the completion', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const original = hostPanel(state,'disconnected');
    const file = original.find(el => el.tagName === 'INPUT' && el.type === 'file');
    let finish;
    file.files = [{ size: 8000, text: () => new Promise(resolve => { finish = resolve; }) }];
    const reading = file.dispatch('change');
    assert.equal(state.pending, true);
    const choose = original.find(el => el.tagName === 'BUTTON');
    assert.notEqual(choose.disabled, true, 'keep the selection control focusable');
    assert.equal(choose.getAttribute('aria-disabled'), 'true');
    file.click = () => assert.fail('a pending read must not reopen the file chooser');
    await choose.dispatch('click');
    const replacement = hostPanel(state,'disconnected');
    assert.equal(replacement.getAttribute('aria-busy'), 'true');
    finish(JSON.stringify(await report('win32', Date.now())));
    await reading;
    assert.equal(state.pending, false);
    assert.equal(state.error, null);
    assert.match(replacement.textContent, /4건 \/ 24시간/);
    assert.equal(replacement.find(el => el.tagName === 'BUTTON').getAttribute('aria-disabled'), 'false');
  });
});


test('identical report re-selection preserves history; conflicting contents at same time never form a trend', async () => {
  const first = normalizeHostObservation(await report('win32', T), T);
  const added = hostHistoryTransition([], first, 'a'.repeat(64));
  assert.equal(added.history.length, 1);
  assert.equal(added.conflict, false);
  const repeated = hostHistoryTransition(added.history, first, 'a'.repeat(64));
  assert.equal(repeated.reason, 'DUPLICATE_REPORT');
  assert.deepEqual(repeated.history, added.history);
  const forgedSameTime = structuredClone(first);
  forgedSameTime.windowsEvents.system.warning += 3;
  const conflict = hostHistoryTransition(added.history, forgedSameTime, 'b'.repeat(64));
  assert.equal(conflict.reason, 'REPORT_TIME_CONFLICT');
  assert.equal(conflict.history.length, 1);
  assert.equal(conflict.history[0].windowsEventCount, null);
  assert.equal(conflict.history[0].conflict, true);
  assert.equal(hostComparison([{
    time: T - 60_000, platform: 'win32', windowsEventCount: 2,
  }, ...conflict.history]), null);
});

test('a current report with a stale individual sensor is partial rather than wholly verified', async () => {
  const original = normalizeHostObservation(await report('win32', T), T);
  const network = { ...original.network, measuredAt: new Date(T - 20_000).toISOString() };
  const delayed = { ...original, network };
  const quality = hostReportQuality(delayed, T + 15 * 60_000 - 5000);
  assert.equal(quality.freshness, 'recent');
  assert.equal(quality.feeds.network.freshness, 'stale');
  assert.equal(quality.feeds.firewall.freshness, 'recent');
  assert.equal(quality.coverage, 'partial');
  assert.equal(quality.observedFeeds, 2);
});

test('Windows-only nonapplicable status remains identifiable even when a macOS or Linux report is old', async () => {
  await withDocument(async () => {
    for (const platform of ['linux', 'darwin']) {
      const original = normalizeHostObservation(await report(platform, T), T);
      const root = hostPanel({ pending: false, latest: original, history: [], error: null, requestId: 0 }, 'disconnected');
      const card = root.find(el => el.getAttribute('data-host-card') === 'windows-events');
      assert.match(card.textContent, /해당 없음/);
      assert.match(card.textContent, /Windows 전용/);
      assert.match(root.textContent, /SDP 미연결/);
    }
  });
});

test('historical pairs can be explicitly bound to the consented pair, rather than a reused approval', () => {
  const window = end => ({ windowStart: new Date(end - 86400000).toISOString(), windowEnd: new Date(end).toISOString() });
  const rows = [{ time: T - 20_000, platform: 'win32', windowsEventCount: 8, fingerprint: 'a', ...window(T - 20_000) },
    { time: T, platform: 'win32', windowsEventCount: 12, fingerprint: 'b', ...window(T) }];
  assert.equal(hostComparison(rows).delta, 4);
  assert.equal(hostComparison(rows, 'nonmatching-previous-pair'), null);
  assert.equal(hostComparison(rows, [T - 20_000, 'a', T, 'b'].join(':')).delta, 4);
});


test('student host details remain expanded through a same-state redraw', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state,'disconnected');
    const input = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
    const json = JSON.stringify(await report('win32', Date.now()));
    input.files = [{ size: Buffer.byteLength(json), text: async () => json }];
    await input.dispatch('change');
    const choose = () => root.find(el => el.tagName === 'DETAILS'
      && el.children.some(node => node.tagName === 'SUMMARY' && /네트워크 상세/.test(node.textContent)));
    const old = choose();
    assert.ok(old);
    old.open = true;
    state.hostRedraw();
    assert.equal(choose()?.open, true, 'refresh must keep keyboard-open disclosures open');
  });
});

test('older incomplete Windows profiles are downgraded and unknown Enabled remains unknown', async () => {
  const input = await report('win32', T);
  input.firewall.profiles = input.firewall.profiles.slice(0, 1);
  input.firewall.status = 'ok'; // older unsigned report overstated coverage
  input.firewall.profiles[0].enabled = null;
  const parsed = normalizeHostObservation(input, T);
  assert.equal(parsed.firewall.status, 'partial');
  assert.equal(parsed.firewall.profiles[0].enabled, null);
  assert.equal(parsed.firewall.reason, 'FIREWALL_PROFILE_INCOMPLETE');
  const evidence = buildClaireHostAggregateEvidence(parsed, new Date(T).toISOString());
  assert.equal(evidence.measurements.firewallBackends.status, 'partial');
  assert.equal(evidence.measurements.firewallBackends.unit, 'profiles');
});
test('per-tool Linux failures are retained without accepting arbitrary values', async () => {
  const input = await report('linux', T);
  const parsed = normalizeHostObservation(input, T);
  assert.equal(parsed.firewall.failures.length, 2);
  assert.ok(parsed.firewall.failures.every(row => row.reason === 'COMMAND_NOT_FOUND'));
  input.firewall.failures[0].reason = 'PRIVATE_DETAIL';
  const invalid = normalizeHostObservation(input, T);
  assert.equal(invalid.firewall.reason, 'INVALID_REPORT_FIELD');
  assert.doesNotMatch(JSON.stringify(invalid.firewall), /PRIVATE_DETAIL/);
});
test('aggregate includes each source freshness and the exact Windows window', async () => {
  const parsed = normalizeHostObservation(await report('win32', T), T);
  parsed.network.measuredAt = new Date(T - 20_000).toISOString();
  const at = new Date(T + 15 * 60_000 - 5000).toISOString();
  const evidence = buildClaireHostAggregateEvidence(parsed, at);
  assert.equal(evidence.provenance.freshness, 'recent');
  assert.equal(evidence.provenance.coverage, 'partial');
  assert.equal(evidence.sourceStatus.network.freshness, 'stale');
  assert.equal(evidence.measurements.networkInterfaces.freshness, 'recent');
  assert.equal(evidence.measurements.windowsSystemErrors.freshness, 'recent');
  assert.deepEqual(evidence.windowsEventWindow, { start: parsed.windowsEvents.windowStart, end: parsed.windowsEvents.windowEnd });
  assert.equal(evidence.provenance.platform, 'win32');
  const legacy = structuredClone(parsed);
  delete legacy.network.parts;
  assert.equal(buildClaireHostAggregateEvidence(legacy, at).measurements.networkInterfaces.freshness, 'stale');
});

test('unknown report reason strings are not reflected into rendered or normalized output', async () => {
  const raw = await report('win32', T);
  raw.firewall = { status: 'unavailable', source: raw.firewall.source, measuredAt: raw.firewall.measuredAt, reason: 'PRIVATE_DIAGNOSTIC_TEXT' };
  const parsed = normalizeHostObservation(raw, T);
  assert.equal(parsed.firewall.reason, 'INVALID_REPORT_FIELD');
  assert.doesNotMatch(JSON.stringify(parsed), /PRIVATE_DIAGNOSTIC_TEXT/);
});

test('host aggregate export removes its anchor when a browser click fails and retains the report',async t=>{
  await withDocument(async()=>{
    const latest=normalizeHostObservation(await report('win32',Date.now()));
    const state={pending:false,latest,history:[],error:null,requestId:0};
    const root=hostPanel(state,'disconnected');
    const output=root.find(el=>el.tagName==='BUTTON'&&el.textContent.includes('주소·식별자 제외 집계'));
    const attached=[],revoked=[],timers=[];
    document.body={append(link){attached.push(link);}};
    const create=document.createElement;
    document.createElement=tag=>{
      const element=create(tag);
      if(tag==='a'){
        element.click=()=>{throw Error('private blocked click');};
        element.remove=()=>{attached.splice(attached.indexOf(element),1);};
      }
      return element;
    };
    t.mock.method(URL,'createObjectURL',()=> 'blob:fixture-host');
    t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
    t.mock.method(globalThis,'setTimeout',(fn,delay)=>{timers.push({fn,delay});return 1;});
    await output.click();
    assert.equal(attached.length,0);
    assert.equal(state.latest,latest);
    assert.equal(output.disabled,false);
    assert.match(root.textContent,/집계 파일 저장 확인 불가/u);
    assert.doesNotMatch(root.textContent,/private blocked/u);
    assert.equal(revoked.length,0);
    assert.equal(timers.length,1);assert.equal(timers[0].delay,5000);
    timers[0].fn();assert.deepEqual(revoked,['blob:fixture-host']);
  });
});

for (const outcome of ['requested', 'failed']) {
  test(`host export ${outcome} feedback survives provided status replacement and cancelled selection`, async t => {
    await withDocument(async () => {
      const requested = /집계 JSON 저장을 요청했습니다/;
      const failed = /집계 파일 저장 확인 불가/;
      const message = outcome === 'requested' ? requested : failed;
      let fails = outcome === 'failed', saves = 0, reads = 0;
      const timers = new Map(); let timerId = 0;
      t.mock.method(globalThis, 'setTimeout', (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; });
      t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
      t.mock.method(URL, 'createObjectURL', () => { saves++; if (fails) throw Error('ordinary download unavailable'); return 'blob:host-export-journey'; });
      t.mock.method(URL, 'revokeObjectURL', () => {});
      const view = createStudentView(), mount = document.createElement('div'), outside = document.createElement('button');
      document.body.append(mount, outside);
      let root = view.renderStatus({ mode: 'disconnected' }); mount.append(root);
      const input = () => root.querySelector('#student-host-observation-file');
      const output = () => root.querySelectorAll('button').find(el => el.textContent.includes('집계 JSON 저장'));
      const result = () => root.querySelector('#student-host-export-status');
      const value = JSON.stringify(await report('win32', Date.now()));
      input().files = [{ size: Buffer.byteLength(value), text: async () => { reads++; return value; } }];
      await input().dispatch('change');
      await output().click();
      assert.match(root.textContent, message);
      outside.focus();
      for (const mode of ['disconnected', 'demo']) {
        root = view.renderStatus({ mode }); mount.replaceChildren(root); await Promise.resolve();
        assert.match(root.textContent, message, 'unrelated provided status replacements retain the save outcome');
        assert.match(root.textContent, /4건 \/ 24시간/);
        assert.equal(document.activeElement, outside);
      }
      assert.equal(result().getAttribute('role'), 'status');
      assert.equal(result().getAttribute('aria-live'), 'polite');
      assert.match(result().textContent, message);
      const readStatus = root.find(el => el.tagName === 'P' && el.getAttribute('role') === 'status');
      assert.match(readStatus.textContent, /파일 확인/);
      assert.doesNotMatch(readStatus.textContent, /저장/);
      assert.equal(reads, 1); assert.equal(saves, 1);

      await root.querySelector('button').click();
      input().files = []; await input().dispatch('change');
      assert.match(result().textContent, message, 'a cancelled chooser does not replace the selected report or its outcome');
      assert.equal(reads, 1); assert.equal(saves, 1);

      fails = !fails; await output().click();
      assert.match(result().textContent, fails ? failed : requested);
      assert.doesNotMatch(result().textContent, message, 'a new save replaces the prior outcome');
      assert.equal(saves, 2);

      let finish;
      input().files = [{ size: 100, text: () => { reads++; return new Promise(resolve => { finish = resolve; }); } }];
      const loading = input().dispatch('change');
      assert.equal(result().textContent, '', 'an actual new file clears the prior report save result immediately');
      assert.match(root.textContent, /읽고 검증하는 중/);
      await output().click(); assert.equal(saves, 2, 'pending imports cannot initiate another save');
      root = view.renderStatus({ mode: 'demo' }); mount.replaceChildren(root); await Promise.resolve();
      assert.equal(result().textContent, '');
      finish('{invalid-json'); await loading;
      assert.equal(result().textContent, '');
      assert.match(root.textContent, /확인 불가/);
      await output().click(); assert.equal(saves, 2, 'an invalid replacement cannot export an earlier report');
      assert.equal(reads, 2);
      assert.equal(document.activeElement, outside);
      for (const timer of timers.values()) { assert.equal(timer.delay, 5000); timer.fn(); }
    });
  });

  test(`host export ${outcome} feedback survives freshness redraw without repeated live-region writes or cleanup leaks`, async t => {
    await withDocument(async () => {
      const previousWindow = globalThis.window;
      let now = T + 900_000, tick, saves = 0;
      const timers = [], revoked = [];
      t.mock.method(Date, 'now', () => now);
      globalThis.window = { location: { pathname: '/' }, setInterval(fn) { tick = fn; return 1; }, clearInterval() {}, addEventListener() {} };
      t.mock.method(URL, 'createObjectURL', () => { saves++; return 'blob:host-export-cleanup'; });
      t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
      t.mock.method(globalThis, 'setTimeout', (fn, delay) => { timers.push({ fn, delay }); return timers.length; });
      try {
        const latest = normalizeHostObservation(await report('win32', T), now);
        const state = { pending:false, latest, loadedAt:new Date(T).toISOString(), history:[], error:null, requestId:0 };
        let root = hostPanel(state, 'disconnected');
        const mount = document.createElement('div'), outside = document.createElement('button');
        document.body.append(mount, outside); mount.append(root); outside.focus();
        const create = document.createElement;
        t.mock.method(document, 'createElement', tag => {
          const element = create(tag);
          if (tag === 'a' && outcome === 'failed') element.click = () => { throw Error('ordinary click unavailable'); };
          return element;
        });
        const output = () => root.querySelectorAll('button').find(el => el.textContent.includes('집계 JSON 저장'));
        await output().click();
        const message = outcome === 'requested' ? /집계 JSON 저장을 요청했습니다/ : /집계 파일 저장 확인 불가/;
        assert.match(root.textContent, message);
        assert.equal(document.body.children.filter(el => el.tagName === 'A').length, 0, 'temporary download anchor is removed');
        const status = root.querySelector('#student-host-export-status');
        assert.ok(status, 'the save outcome has its own live region');
        const text = Object.getOwnPropertyDescriptor(ElementStub.prototype, 'textContent');
        let writes = 0;
        Object.defineProperty(status, 'textContent', { get() { return text.get.call(this); }, set(value) { writes++; text.set.call(this, value); } });
        state.hostRedraw(); now++; tick();
        assert.match(root.textContent, /오래된 보고서 또는 원천/);
        assert.match(status.textContent, message);
        assert.equal(writes, 0, 'unrelated redraws must not rewrite the unchanged live-region text');
        root = hostPanel(state, 'demo'); mount.replaceChildren(root); await Promise.resolve();
        assert.match(root.querySelector('#student-host-export-status').textContent, message);
        assert.equal(state.latest, latest); assert.equal(saves, 1);
        for (const flag of ['pending', 'hostConflict']) {
          state[flag] = true; state.hostRedraw(); await output().click();
          assert.equal(saves, 1, `${flag} blocks the export without replacing its outcome`);
          assert.match(root.querySelector('#student-host-export-status').textContent, message);
          state[flag] = false;
        }
        state.hostExportOutcome = 'unknown outcome'; state.hostRedraw();
        assert.equal(root.querySelector('#student-host-export-status').textContent, '', 'only known outcome codes may be displayed');
        assert.doesNotMatch(root.textContent, /unknown outcome|ordinary click unavailable/);
        assert.equal(document.activeElement, outside);
        assert.deepEqual(revoked, []); assert.equal(timers.length, 1); assert.equal(timers[0].delay, 5000);
        timers[0].fn(); assert.deepEqual(revoked, ['blob:host-export-cleanup']);
      } finally { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; }
    });
  });
}

test('independent network evidence retains a valid count and never exports a failed DNS array as zero', async () => {
  const raw = await report('win32', T);
  raw.network.dns = [];
  raw.network.status = 'partial';
  raw.network.reason = 'NETWORK_PARTIAL';
  raw.network.parts.dns.status = 'unavailable';
  raw.network.parts.dns.reason = 'NETWORK_DNS_READ_FAILED';
  const parsed = normalizeHostObservation(raw, T);
  assert.equal(parsed.network.parts.interfaces.status, 'ok');
  const evidence = buildClaireHostAggregateEvidence(parsed, new Date(T).toISOString());
  assert.equal(evidence.measurements.networkInterfaces.value, 1);
  assert.equal(evidence.measurements.networkInterfaces.status, 'observed');
  assert.equal(evidence.measurements.dnsServers.value, null);
  assert.equal(evidence.measurements.dnsServers.reason, 'NETWORK_DNS_READ_FAILED');
  assert.doesNotMatch(JSON.stringify(evidence), /fe80::1|eth0/);
});
test('legacy v1 report without parts keeps the old validation contract', async () => {
  const raw = await report('win32', T);
  delete raw.network.parts;
  assert.equal(normalizeHostObservation(raw, T).network.status, 'ok');
  raw.network.dns = ['not-an-address'];
  assert.equal(normalizeHostObservation(raw, T).network.status, 'unavailable');
});
for (const scenario of [
  { label: 'legacy success', legacy: true, status: 'ok', knownEmpty: true },
  { label: 'explicit DNS success', legacy: false, status: 'ok', knownEmpty: true },
  { label: 'legacy partial failure', legacy: true, status: 'partial', knownEmpty: false },
  { label: 'legacy unavailable', legacy: true, status: 'unavailable', knownEmpty: false },
  { label: 'explicit DNS failure', legacy: false, status: 'partial', knownEmpty: false },
]) {
  test(`host DNS empty display: ${scenario.label}`, async () => {
    await withDocument(async () => {
      const raw = await report('win32', Date.now());
      raw.network.dns = [];
      raw.network.status = scenario.status;
      raw.network.reason = scenario.status === 'partial' ? 'NETWORK_PARTIAL'
        : scenario.status === 'unavailable' ? 'NETWORK_READ_FAILED' : null;
      if (scenario.legacy) delete raw.network.parts;
      else if (scenario.status !== 'ok') Object.assign(raw.network.parts.dns,
        { status: 'unavailable', reason: 'NETWORK_DNS_READ_FAILED' });
      if (scenario.status === 'unavailable') raw.network.interfaces = [];
      const parsed = normalizeHostObservation(raw);
      assert.equal(parsed.status, 'ok');
      assert.equal(parsed.network.status, scenario.status);
      const metric = buildClaireHostAggregateEvidence(parsed).measurements.dnsServers;
      if (scenario.knownEmpty) assert.deepEqual([metric.status, metric.value], ['observed', 0]);
      else assert.notEqual(metric.status, 'observed');

      const root = createStudentView().renderStatus({ mode: 'disconnected' });
      document.body.append(root);
      const input = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
      const value = JSON.stringify(raw);
      input.files = [{ size: Buffer.byteLength(value), text: async () => value }];
      await input.dispatch('change');
      const detail = root.find(el => el.tagName === 'DETAILS'
        && el.querySelector('summary')?.textContent.startsWith('네트워크 상세'));
      assert.ok(detail, 'the selected report reaches the shared host panel');
      if (scenario.knownEmpty) assert.match(detail.textContent, /DNS: 조회 결과 0개/u);
      else {
        assert.doesNotMatch(detail.textContent, /DNS: 조회 결과 0개/u);
        if (scenario.status === 'partial') assert.match(detail.textContent, /DNS: 확인 불가/u);
      }
    });
  });
}

test('different report generation times with the same Windows window are not a moving-window comparison', async () => {
  const raw = await report('win32', T);
  const first = normalizeHostObservation(raw, T);
  const second = structuredClone(raw);
  second.producedAt = new Date(T + 1000).toISOString();
  second.windowsEvents.system.warning += 3;
  let history = hostHistoryTransition([], first, 'a').history;
  history = hostHistoryTransition(history, normalizeHostObservation(second, T + 1000), 'b').history;
  assert.equal(hostComparison(history), null);
  const next = normalizeHostObservation(await report('win32', T + 5000), T + 5000);
  history = hostHistoryTransition(history, next, 'c').history;
  const compared = hostComparison(history);
  assert.equal(compared.from, T);
  assert.equal(compared.to, T + 5000);
  assert.equal(compared.delta, -3);
});

test('a future DNS observation cannot certify the aggregate network freshness', async () => {
  const raw = await report('win32', T);
  raw.network.parts.dns.measuredAt = new Date(T + 10_000).toISOString();
  const parsed = normalizeHostObservation(raw, T);
  assert.equal(hostReportQuality(parsed, T).feeds.network.freshness, 'clock_skew');
  const evidence = buildClaireHostAggregateEvidence(parsed, new Date(T).toISOString());
  assert.equal(evidence.measurements.dnsServers.freshness, 'clock_skew');
  assert.equal(evidence.measurements.networkInterfaces.freshness, 'recent');
});
test('two unavailable network sources retain independent reasons without reporting zero', async () => {
  const raw = await report('win32', T);
  raw.network.status = 'unavailable';
  raw.network.reason = 'NETWORK_READ_FAILED';
  raw.network.interfaces = [];
  raw.network.dns = [];
  Object.assign(raw.network.parts.interfaces, { status:'unavailable', reason:'NETWORK_INTERFACE_READ_FAILED' });
  Object.assign(raw.network.parts.dns, { status:'unavailable', reason:'PERMISSION_DENIED' });
  const evidence = buildClaireHostAggregateEvidence(normalizeHostObservation(raw, T), new Date(T).toISOString());
  assert.equal(evidence.measurements.networkInterfaces.value, null);
  assert.equal(evidence.measurements.networkInterfaces.reason, 'NETWORK_INTERFACE_READ_FAILED');
  assert.equal(evidence.measurements.dnsServers.value, null);
  assert.equal(evidence.measurements.dnsServers.reason, 'PERMISSION_DENIED');
});

test('provided status replacement preserves host disclosures and keyboard focus across controls', async () => {
  await withDocument(async () => {
    const view = createStudentView();
    let root = view.renderStatus({ mode: 'disconnected' });
    document.body.append(root);
    const select = async time => {
      const value = JSON.stringify(await report('win32', time));
      const file = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
      file.files = [{ size: Buffer.byteLength(value), text: async () => value }];
      await file.dispatch('change');
    };
    await select(Date.now() - 5000); await select(Date.now());
    const network = () => root.querySelectorAll('details').find(el => el.firstElementChild.textContent.startsWith('네트워크 상세'));
    network().open = true;
    const controls = [
      () => network().firstElementChild,
      () => root.querySelector('#student-host-compare-consent'),
      () => root.querySelectorAll('button').find(el => el.textContent.includes('집계 JSON 저장')),
    ];
    for (const control of controls) {
      control().focus();
      root = view.renderStatus({ mode: 'demo' }); document.body.replaceChildren(root);
      await Promise.resolve();
      assert.equal(network().open, true);
      assert.ok(document.activeElement === control(), 'the corresponding new host control must receive focus');
      assert.equal(control().focusOptions?.preventScroll, true, 'equivalent controls preserve the current scroll position');
    }
  });
});

test('queued host focus restoration respects a user move and skips superseded panels', async () => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    let root = hostPanel(state, 'disconnected'); document.body.append(root);
    root.querySelector('button').focus();
    root = hostPanel(state, 'demo'); document.body.replaceChildren(root);
    const outside = document.createElement('button'); document.body.append(outside); outside.focus();
    await Promise.resolve();
    assert.ok(document.activeElement === outside, 'a later user destination must win over queued restoration');

    root.querySelector('button').focus();
    const intermediate = hostPanel(state, 'disconnected'); document.body.replaceChildren(intermediate);
    root = hostPanel(state, 'demo'); document.body.replaceChildren(root);
    await Promise.resolve();
    assert.ok(document.activeElement === root.querySelector('button'), 'rapid replacement must restore only the newest panel');
  });
});

test('host view preservation also covers dashboard-relocated details and pending file completion', async () => {
  await withDocument(async () => {
    const latest = normalizeHostObservation(await report('win32', Date.now()));
    const state = { pending:false, latest, history:[], error:null, requestId:0 };
    const root = hostPanel(state, 'disconnected'), detailMount = document.createElement('div');
    document.body.append(root, detailMount);
    const details = root.find(el => el.getAttribute('data-host-report-details') !== undefined);
    detailMount.append(details);
    const firewall = () => detailMount.querySelectorAll('details').find(el => el.firstElementChild.textContent.startsWith('방화벽 상세'));
    firewall().open = true; firewall().firstElementChild.focus();
    state.hostRedraw();
    assert.ok(details.parentElement === detailMount);
    assert.equal(firewall().open, true);
    assert.ok(document.activeElement === firewall().firstElementChild);
    assert.equal(firewall().firstElementChild.focusOptions?.preventScroll, true);

    let finish;
    const file = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
    file.files = [{ size: 10_000, text: () => new Promise(resolve => { finish = resolve; }) }];
    root.querySelector('button').focus();
    const loading = file.dispatch('change');
    const replacement = hostPanel(state, 'demo'); document.body.replaceChildren(replacement);
    await Promise.resolve();
    assert.equal(replacement.getAttribute('aria-busy'), 'true');
    assert.ok(document.activeElement === replacement.querySelector('button'));
    finish(JSON.stringify(await report('win32', Date.now() + 1000))); await loading;
    assert.equal(replacement.getAttribute('aria-busy'), 'false');
    assert.match(replacement.textContent, /4건 \/ 24시간/);
    assert.match(replacement.textContent, /예제 DEMO/);
    assert.ok(document.activeElement === replacement.querySelector('button'));
  });
});

test('expired comparison uses native focus scrolling for the fallback while preserving disclosures', async t => {
  await withDocument(async () => {
    let now = T;
    t.mock.method(Date, 'now', () => now);
    const first = normalizeHostObservation(await report('win32', T - 5000), T);
    const latest = normalizeHostObservation(await report('win32', T), T);
    let history = hostHistoryTransition([], first, 'a'.repeat(64)).history;
    history = hostHistoryTransition(history, latest, 'b'.repeat(64)).history;
    const state = { pending:false, latest, history, error:null, requestId:0 };
    const root = hostPanel(state, 'demo'), mount = document.createElement('div');
    document.body.append(root, mount);
    mount.append(root.find(el => el.getAttribute('data-host-report-details') !== undefined));
    const network = () => mount.querySelectorAll('details').find(el => el.firstElementChild.textContent.startsWith('네트워크 상세'));
    const comparison = () => mount.querySelector('#student-host-compare-consent');
    network().open = true; comparison().focus();
    now = T + 15 * 60_000;
    state.hostRedraw();
    assert.equal(document.activeElement, comparison());
    assert.equal(comparison().focusOptions?.preventScroll, true, 'the still-available comparison remains the same logical control');
    now++;
    state.hostRedraw();
    const retry = root.querySelector('button');
    assert.equal(comparison(), null);
    assert.equal(document.activeElement, retry);
    assert.notEqual(retry.focusOptions?.preventScroll, true, 'a different fallback target must allow the browser to bring it into view');
    assert.equal(network().open, true);
  });
});

test('host freshness starts with the rendered signature and updates all source time states', async t => {
  await withDocument(async () => {
    const previousWindow = globalThis.window;
    let now = T, tick;
    t.mock.method(Date, 'now', () => now);
    globalThis.window = { location:{ pathname:'/' }, setInterval(fn) { tick = fn; return 1; }, clearInterval() {}, addEventListener() {} };
    try {
      const latest = normalizeHostObservation(await report('win32', T + 24_000), T);
      const state = { pending:false, latest, history:[], error:null, requestId:0 };
      const root = hostPanel(state, 'disconnected'); document.body.append(root);
      const network = () => root.find(el => el.getAttribute('data-host-card') === 'network');
      const initial = network(); now = T + 15_000; tick();
      assert.ok(network() === initial, 'the first unchanged timer tick must not rebuild the view');
      now = T + 30_000; tick(); assert.match(network().textContent, /1개 인터페이스/);
      now = T + 24_000 + 15 * 60_000 + 1; tick(); assert.match(network().textContent, /오래된 보고서 또는 원천/);
    } finally { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; }
  });
});

test('host timer updates DNS detail freshness while its network aggregate is already stale', async t => {
  await withDocument(async () => {
    const previousWindow = globalThis.window;
    let now = T + 885_000, tick;
    t.mock.method(Date, 'now', () => now);
    globalThis.window = { location:{ pathname:'/' }, setInterval(fn) { tick = fn; return 1; }, clearInterval() {}, addEventListener() {} };
    try {
      const raw = await report('win32', T);
      raw.network.measuredAt = raw.network.parts.interfaces.measuredAt = new Date(T - 20_000).toISOString();
      raw.network.parts.dns.measuredAt = new Date(T - 5000).toISOString();
      const latest = normalizeHostObservation(raw, now);
      const root = hostPanel({ pending:false, latest, history:[], error:null, requestId:0 }, 'disconnected');
      document.body.append(root);
      const dnsLine = () => root.find(node => node.tagName === 'P' && node.textContent.startsWith('DNS resolver ·'));
      assert.equal(hostReportQuality(latest, now).feeds.network.freshness, 'stale');
      assert.match(dnsLine().textContent, /^DNS resolver · 조회됨/);
      now = T + 900_000; tick();
      const quality = hostReportQuality(latest, now);
      assert.equal(quality.freshness, 'recent');
      assert.equal(quality.feeds.network.freshness, 'stale');
      assert.match(dnsLine().textContent, /^DNS resolver · 과거 또는 시각 미확인/);
    } finally { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; }
  });
});

test('Windows event envelope failure already includes specific next-step guidance in the host UI', async () => {
  await withDocument(async () => {
    const raw = await report('win32', Date.now()); raw.windowsEvents.status = 'unavailable';
    const latest = normalizeHostObservation(raw);
    const root = hostPanel({ pending:false, latest, history:[], error:null, requestId:0 }, 'disconnected');
    assert.match(root.textContent, /Windows 이벤트 집계 형식이 잘못됐습니다\. 수집기로 새 보고서를 생성하세요\./);
    assert.match(root.textContent, /1개 인터페이스/);
    assert.doesNotMatch(root.textContent, /4건 \/ 24시간/);
  });
});

test('missing report fingerprints are unavailable identity evidence, not conflicting contents', async () => {
  const observed = normalizeHostObservation(await report('win32', T), T);
  const known = hostHistoryTransition([], observed, 'a'.repeat(64)).history;
  const unknown = hostHistoryTransition([], observed, null).history;
  for (const [history, fingerprint] of [[known, null], [unknown, null], [unknown, 'a'.repeat(64)]]) {
    const result = hostHistoryTransition(history, observed, fingerprint);
    assert.equal(result.reason, 'REPORT_IDENTITY_UNAVAILABLE');
    assert.equal(result.conflict, false);
    assert.ok(result.history === history, 'uncertain identity must preserve the original evidence');
    assert.equal(history[0].conflict, false);
  }
  assert.equal(hostHistoryTransition(known, observed, 'a'.repeat(64)).reason, 'DUPLICATE_REPORT');
  const quarantined = hostHistoryTransition(known, observed, 'b'.repeat(64)).history;
  assert.equal(hostHistoryTransition(quarantined, observed, null).reason, 'REPORT_TIME_CONFLICT');
  assert.equal(hostHistoryTransition(quarantined, observed, 'a'.repeat(64)).conflict, true);
});

for (const firstFingerprint of ['known', 'unavailable']) test(`report identity failure preserves ${firstFingerprint} history and explains recovery`, async t => {
  await withDocument(async () => {
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state, 'disconnected'), input = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
    let available = firstFingerprint === 'known';
    t.mock.method(globalThis.crypto.subtle, 'digest', async () => {
      if (!available) throw Error('digest unavailable');
      return new Uint8Array(32).fill(1).buffer;
    });
    const time = Date.now(), original = JSON.stringify(await report('win32', time));
    const select = async value => { input.files = [{ size:Buffer.byteLength(value), text:async()=>value }]; await input.dispatch('change'); };
    await select(original);
    assert.equal(state.latest.status, 'ok', 'a first valid report does not require a fingerprint');
    const originalHistory = state.history;
    available = false; await select(original);
    assert.equal(state.error, 'REPORT_IDENTITY_UNAVAILABLE');
    assert.equal(state.latest, null);
    assert.ok(state.history === originalHistory);
    assert.equal(state.hostConflict, false);
    assert.equal(root.querySelectorAll('button').find(el=>el.textContent.includes('집계 JSON 저장')).disabled, true);
    assert.match(root.textContent, /같은 내용인지 확인할 수 없습니다/);
    assert.match(root.textContent, /새 생성 시각/);
    available = true; await select(original);
    assert.equal(state.error, firstFingerprint === 'known' ? null : 'REPORT_IDENTITY_UNAVAILABLE');
    if (firstFingerprint === 'unavailable') await select(JSON.stringify(await report('win32', time + 1000)));
    assert.equal(state.error, null);
    assert.equal(state.latest.status, 'ok');
    assert.equal(state.history.some(row=>row.conflict), false);
  });
});

test('host read deadline covers a stalled digest, restores retry, and rejects its late completion', async t => {
  await withDocument(async () => {
    let now = 0, serial = 0, finishDigest;
    const timers = new Map();
    t.mock.method(performance, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (fn, delay) => { const id = ++serial; timers.set(id, { fn, delay }); return id; });
    t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
    let digestCalls = 0;
    t.mock.method(globalThis.crypto.subtle, 'digest', () => ++digestCalls === 1
      ? new Promise(resolve => { finishDigest = resolve; }) : Promise.resolve(new Uint8Array(32).fill(2).buffer));
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state, 'disconnected'), input = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
    const time = Date.now(), value = JSON.stringify(await report('win32', time));
    input.files = [{ size:Buffer.byteLength(value), text:async()=>value }];
    const first = input.dispatch('change');
    let second;
    try {
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(state.pending, true);
      assert.equal(timers.size, 1, 'verification must keep the original read deadline active');
      now = 10_000;
      const [id, timer] = [...timers][0]; timers.delete(id); timer.fn();
      await first;
      assert.equal(state.error, 'FILE_READ_TIMEOUT');
      assert.equal(state.pending, false);
      assert.equal(state.history.length, 0);
      assert.equal(root.querySelector('button').getAttribute('aria-disabled'), 'false');
      let finishFile;
      input.files = [{ size:10_000, text:()=>new Promise(resolve=>{finishFile=resolve;}) }];
      second = input.dispatch('change');
      await new Promise(resolve=>setImmediate(resolve));
      finishDigest(new Uint8Array(32).fill(1).buffer);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(state.pending, true, 'old verification cannot finish the new read');
      assert.equal(state.latest, null);
      assert.equal(state.history.length, 0);
      finishFile(JSON.stringify(await report('win32', time + 1000))); await second;
      assert.equal(state.error, null);
      assert.equal(state.latest.producedAt, new Date(time + 1000).toISOString());
      assert.equal(state.history.length, 1);
      assert.equal(timers.size, 0);
    } finally {
      finishDigest?.(new Uint8Array(32).buffer);
      await first.catch(()=>{});
      if (second && state.pending) for (const timer of [...timers.values()]) { now += 10_000; timer.fn(); }
      await second?.catch(()=>{});
    }
  });
});

test('host read and fingerprint share one monotonic budget even before the timer callback runs', async t => {
  await withDocument(async () => {
    let now = 0, serial = 0;
    const timers = new Map();
    t.mock.method(performance, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (fn, delay) => { const id = ++serial; timers.set(id, { fn, delay }); return id; });
    t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
    t.mock.method(globalThis.crypto.subtle, 'digest', async () => { now = 10_001; return new Uint8Array(32).buffer; });
    const state = { pending:false, latest:null, history:[], error:null, requestId:0 };
    const root = hostPanel(state, 'disconnected'), input = root.find(el => el.tagName === 'INPUT' && el.type === 'file');
    const value = JSON.stringify(await report('win32', Date.now()));
    input.files = [{ size:Buffer.byteLength(value), text:async()=>{ now = 8000; return value; } }];
    await input.dispatch('change');
    assert.equal(state.error, 'FILE_READ_TIMEOUT');
    assert.equal(state.pending, false);
    assert.equal(state.latest, null);
    assert.equal(state.history.length, 0);
    assert.equal(timers.size, 0);
  });
});

const evidenceStamp = time => new Date(time).toISOString();
const eventMetricKeys = ['windowsSystemWarnings', 'windowsSystemErrors', 'windowsApplicationWarnings', 'windowsApplicationErrors'];

test('host evidence keeps each network clock independent in both partial-source directions', async () => {
  const names = { interfaces: 'networkInterfaces', dns: 'dnsServers' };
  for (const fresh of ['interfaces', 'dns']) for (const siblingState of ['ok', 'partial', 'unavailable']) {
    const raw = await report('win32', T), sibling = fresh === 'dns' ? 'interfaces' : 'dns';
    raw.network.measuredAt = raw.network.parts[sibling].measuredAt = evidenceStamp(T - 20_000);
    raw.network.parts[sibling].status = siblingState;
    raw.network.parts[sibling].reason = siblingState === 'ok' ? null : siblingState === 'partial' ? 'RESULT_LIMIT' : 'PERMISSION_DENIED';
    raw.network.status = siblingState === 'ok' ? 'ok' : 'partial';
    if (siblingState === 'unavailable') raw.network[sibling] = [];
    const at = T + 899_000, parsed = normalizeHostObservation(raw, at);
    const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(at));
    const own = output.measurements[names[fresh]], other = output.measurements[names[sibling]];
    assert.equal(output.sourceStatus.network.freshness, 'stale');
    assert.equal(output.sourceStatus.network.state, siblingState === 'ok' ? 'observed' : 'partial');
    assert.deepEqual([own.status, own.value, own.freshness, own.reason], ['observed', 1, 'recent', null], fresh + '/' + siblingState);
    assert.equal(own.measuredAt, evidenceStamp(T));
    assert.equal(other.freshness, 'stale');
    assert.equal(other.status, siblingState === 'ok' ? 'observed' : siblingState);
    assert.equal(other.value, siblingState === 'unavailable' ? null : 1);
  }
});

test('host evidence applies exact source-clock boundaries without discarding historical values', async () => {
  for (const key of ['interfaces', 'dns']) for (const [offset, at, freshness] of [
    [0, T + 900_000, 'recent'], [0, T + 900_001, 'stale'],
    [5000, T, 'recent'], [5001, T, 'clock_skew'],
  ]) {
    const raw = await report('win32', T);
    raw.network.parts[key].measuredAt = evidenceStamp(T + offset);
    const parsed = normalizeHostObservation(raw, at);
    const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(at));
    const metric = output.measurements[key === 'interfaces' ? 'networkInterfaces' : 'dnsServers'];
    assert.deepEqual([metric.status, metric.value, metric.freshness, metric.reason], ['observed', 1, freshness, null]);
    assert.equal(output.sourceStatus.network.freshness, freshness);
  }
});

test('host evidence preserves successful Windows logs while siblings fail or reach the cap', async () => {
  for (const failed of ['system', 'application']) for (const failure of [
    { status: 'unavailable', reason: 'PERMISSION_DENIED', warning: null, error: null },
    { status: 'partial', reason: 'EVENT_LIMIT_EXCEEDED', warning: null, error: null },
    { status: 'unavailable', reason: 'fixture-private-reason', warning: null, error: null },
  ]) {
    const raw = await report('win32', T), good = failed === 'system' ? 'application' : 'system';
    raw.windowsEvents.status = 'partial';
    raw.windowsEvents[failed] = failure;
    raw.windowsEvents[good] = { status: 'ok', warning: 0, error: 2 };
    const parsed = normalizeHostObservation(raw, T), before = structuredClone(parsed);
    const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(T));
    assert.equal(output.sourceStatus.windowsEvents.state, 'partial');
    assert.equal(output.provenance.coverage, 'partial');
    const goodPrefix = good === 'system' ? 'windowsSystem' : 'windowsApplication';
    const failedPrefix = failed === 'system' ? 'windowsSystem' : 'windowsApplication';
    for (const [kind, value] of [['Warnings', 0], ['Errors', 2]]) {
      const metric = output.measurements[goodPrefix + kind];
      assert.deepEqual([metric.status, metric.value, metric.reason], ['observed', value, null]);
      const rejected = output.measurements[failedPrefix + kind];
      assert.deepEqual([rejected.status, rejected.value, rejected.reason],
        ['unavailable', null, failure.reason === 'fixture-private-reason' ? 'INVALID_REPORT_FIELD' : failure.reason]);
    }
    assert.doesNotMatch(JSON.stringify(output), /fixture-private-reason|fe80::1|eth0/);
    assert.deepEqual(parsed, before, 'projection must not change the selected report');
  }
});

test('host evidence rejects invalid canonical Windows metadata before exporting status counts or window', async () => {
  const source = normalizeHostObservation(await report('win32', T), T);
  const cases = [
    ['missing time', data => { delete data.measuredAt; }],
    ['noncanonical time', data => { data.measuredAt = '2026-10-31T02:00:00Z'; }],
    ['missing start', data => { delete data.windowStart; }],
    ['missing end', data => { delete data.windowEnd; }],
    ['wrong duration', data => { data.windowStart = evidenceStamp(T - 86400000 + 1); }],
    ['window/time mismatch', data => { data.measuredAt = evidenceStamp(T + 1); }],
    ['distant time', data => {
      data.measuredAt = data.windowEnd = evidenceStamp(T + 30001);
      data.windowStart = evidenceStamp(T + 30001 - 86400000);
    }],
    ['source spoof', data => { data.source = 'fixture-private-source'; }],
    ['missing detection', data => { delete data.detection; }],
    ['detection claim', data => { data.detection = true; }],
    ['explicit null hours', data => { data.windowHours = null; }],
    ['wrong hours', data => { data.windowHours = 12; }],
    ['explicit null cap', data => { data.limitPerLog = null; }],
    ['wrong cap', data => { data.limitPerLog = 4000; }],
    ['unavailable parent with good logs', data => { data.status = 'unavailable'; }],
    ['partial parent with good logs', data => { data.status = 'partial'; }],
  ];
  for (const [label, mutate] of cases) {
    const parsed = structuredClone(source);
    mutate(parsed.windowsEvents);
    const before = structuredClone(parsed), output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(T));
    assert.equal(output.sourceStatus.windowsEvents.state, 'unavailable', label);
    assert.equal(output.provenance.observedFeeds, 2, label);
    assert.equal(output.provenance.coverage, 'partial', label);
    assert.equal(output.windowsEventWindow, null, label);
    for (const key of eventMetricKeys) {
      assert.equal(output.measurements[key].value, null, label + '/' + key);
      assert.equal(output.measurements[key].status, 'unavailable', label + '/' + key);
    }
    assert.doesNotMatch(JSON.stringify(output), /fixture-private-source/);
    assert.deepEqual(parsed, before, label);
  }
});

test('host evidence enforces the combined canonical log cap and preserves a valid sibling', async () => {
  for (const log of ['system', 'application']) for (const row of [
    { status: 'ok', warning: 2000, error: 1 },
    { status: 'ok', warning: -1, error: 0 },
    { status: 'ok', warning: 1.5, error: 0 },
    { status: 'partial', reason: 'EVENT_LIMIT_EXCEEDED', warning: 1, error: null },
  ]) {
    const parsed = normalizeHostObservation(await report('win32', T), T);
    parsed.windowsEvents[log] = row;
    const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(T));
    const badPrefix = log === 'system' ? 'windowsSystem' : 'windowsApplication';
    const goodPrefix = log === 'system' ? 'windowsApplication' : 'windowsSystem';
    assert.equal(output.sourceStatus.windowsEvents.state, 'partial');
    assert.equal(output.sourceStatus.windowsEvents.reason, 'EVENT_RESPONSE_INVALID');
    assert.equal(output.provenance.observedFeeds, 2);
    for (const kind of ['Warnings', 'Errors']) {
      assert.equal(output.measurements[badPrefix + kind].value, null);
      assert.equal(output.measurements[badPrefix + kind].reason, 'INVALID_REPORT_FIELD');
      assert.equal(output.measurements[goodPrefix + kind].status, 'observed');
      assert.equal(output.measurements[goodPrefix + kind].reason, null);
    }
    assert.deepEqual(output.windowsEventWindow, { start: parsed.windowsEvents.windowStart, end: parsed.windowsEvents.windowEnd });
  }
  const atLimit = normalizeHostObservation(await report('win32', T), T);
  atLimit.windowsEvents.system = { status: 'ok', warning: 1200, error: 800 };
  const output = buildClaireHostAggregateEvidence(atLimit, evidenceStamp(T));
  assert.equal(output.sourceStatus.windowsEvents.state, 'observed');
  assert.equal(output.measurements.windowsSystemWarnings.value + output.measurements.windowsSystemErrors.value, 2000);
});

test('host evidence retains normalized Windows failure reasons without recreating missing evidence', async () => {
  const raw = await report('win32', T);
  raw.windowsEvents.status = 'unavailable';
  const parsed = normalizeHostObservation(raw, T);
  assert.equal(parsed.windowsEvents.reason, 'EVENT_RESPONSE_INVALID');
  for (const field of ['detection', 'windowStart', 'windowEnd', 'system', 'application'])
    assert.equal(Object.hasOwn(parsed.windowsEvents, field), false);
  const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(T));
  assert.deepEqual(output.sourceStatus.windowsEvents, { state: 'unavailable',
    reason: 'EVENT_RESPONSE_INVALID', source: 'windows:Get-WinEvent(System+Application)',
    measuredAt: evidenceStamp(T), freshness: 'recent' });
  assert.equal(output.windowsEventWindow, null);
  for (const key of eventMetricKeys) {
    assert.equal(output.measurements[key].value, null);
    assert.equal(output.measurements[key].reason, 'EVENT_RESPONSE_INVALID');
  }
  const malformed = await report('win32', T);
  malformed.windowsEvents.system.warning = -1;
  const partial = buildClaireHostAggregateEvidence(normalizeHostObservation(malformed, T), evidenceStamp(T));
  assert.equal(partial.sourceStatus.windowsEvents.reason, 'EVENT_RESPONSE_INVALID');
  assert.equal(partial.measurements.windowsApplicationWarnings.status, 'observed');
});

test('host evidence accepts canonical omissions while raw Windows metadata stays mandatory', async () => {
  const raw = await report('win32', T);
  const parsed = normalizeHostObservation(raw, T);
  assert.equal(Object.hasOwn(parsed.windowsEvents, 'windowHours'), false);
  assert.equal(Object.hasOwn(parsed.windowsEvents, 'limitPerLog'), false);
  assert.equal(buildClaireHostAggregateEvidence(parsed, evidenceStamp(T)).measurements.windowsSystemWarnings.status, 'observed');
  for (const field of ['windowHours', 'limitPerLog', 'detection']) {
    const missing = structuredClone(raw); delete missing.windowsEvents[field];
    assert.equal(normalizeHostObservation(missing, T).windowsEvents.status, 'unavailable', field);
  }
  for (const platform of ['darwin', 'linux']) {
    const canonical = normalizeHostObservation(await report(platform, T), T);
    assert.equal(Object.hasOwn(canonical.windowsEvents, 'detection'), false);
    const evidence = buildClaireHostAggregateEvidence(canonical, evidenceStamp(T));
    assert.equal(evidence.sourceStatus.windowsEvents.state, 'not_applicable');
    assert.equal(evidence.windowsEventWindow, null);
    for (const key of eventMetricKeys) {
      assert.deepEqual([evidence.measurements[key].status, evidence.measurements[key].value,
        evidence.measurements[key].reason], ['not_applicable', null, 'WINDOWS_ONLY']);
    }
    canonical.windowsEvents.detection = true;
    assert.equal(buildClaireHostAggregateEvidence(canonical, evidenceStamp(T)).sourceStatus.windowsEvents.state, 'unavailable');
  }
});

test('host evidence keeps valid historical Windows counts with their own freshness', async () => {
  const parsed = normalizeHostObservation(await report('win32', T), T);
  for (const [at, freshness] of [[T + 900_000, 'recent'], [T + 900_001, 'stale'], [T - 5000, 'recent'], [T - 5001, 'clock_skew']]) {
    const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(at));
    assert.equal(output.sourceStatus.windowsEvents.freshness, freshness);
    assert.deepEqual([output.measurements.windowsSystemWarnings.status, output.measurements.windowsSystemWarnings.value,
      output.measurements.windowsSystemWarnings.freshness, output.measurements.windowsSystemWarnings.reason], ['observed', 2, freshness, null]);
    assert.deepEqual(output.windowsEventWindow, { start: parsed.windowsEvents.windowStart, end: parsed.windowsEvents.windowEnd });
  }
});

test('host evidence revalidates canonical network and firewall before quality and count projection', async () => {
  for (const [label, feed, field, mutate, expected] of [
    ['missing firewall time', 'firewall', 'firewallBackends', value => { delete value.firewall.measuredAt; }, 'unavailable'],
    ['duplicate firewall profile', 'firewall', 'firewallBackends', value => { value.firewall.profiles.push({ ...value.firewall.profiles[0] }); }, 'unavailable'],
    ['invalid network part time', 'network', 'networkInterfaces', value => { value.network.parts.interfaces.measuredAt = 'fixture-invalid-time'; }, 'partial'],
    ['legacy network count limit', 'network', 'networkInterfaces', value => {
      delete value.network.parts;
      value.network.interfaces = Array.from({ length: 33 }, () => structuredClone(value.network.interfaces[0]));
    }, 'unavailable'],
  ]) {
    const parsed = normalizeHostObservation(await report('win32', T), T);
    mutate(parsed);
    const before = structuredClone(parsed), output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(T));
    assert.equal(output.sourceStatus[feed].state, expected, label);
    assert.equal(output.measurements[field].status, 'unavailable', label);
    assert.equal(output.measurements[field].value, null, label);
    assert.equal(output.provenance.observedFeeds, 2, label);
    assert.equal(output.provenance.coverage, 'partial', label);
    if (expected === 'partial') assert.deepEqual([output.measurements.dnsServers.status, output.measurements.dnsServers.value], ['observed', 1]);
    assert.deepEqual(parsed, before, label);
    assert.doesNotMatch(JSON.stringify(output), /fixture-invalid-time|fe80::1|eth0/);
  }
});

test('host evidence preserves Linux legacy missing failure details without loosening raw arrays', async () => {
  for (const status of ['partial', 'unavailable']) {
    const raw = await report('linux', T);
    delete raw.firewall.failures;
    if (status === 'partial') Object.assign(raw.firewall, { status, reason: 'OTHER_BACKEND_UNVERIFIED',
      backends: [{ backend: 'linux:ufw(status)', state: 'disabled' }] });
    const parsed = normalizeHostObservation(raw, T);
    assert.equal(parsed.firewall.status, status);
    assert.deepEqual(parsed.firewall.failures, []);
    const output = buildClaireHostAggregateEvidence(parsed, evidenceStamp(T));
    assert.equal(output.sourceStatus.firewall.state, status);
    assert.equal(output.measurements.firewallBackends.status, status);
    assert.equal(output.measurements.firewallBackends.value, status === 'partial' ? 1 : null);
    assert.equal(output.sourceStatus.firewall.reason, parsed.firewall.reason);
    raw.firewall.failures = [];
    const invalidRaw = normalizeHostObservation(raw, T);
    assert.equal(invalidRaw.firewall.status, 'unavailable');
    assert.equal(invalidRaw.firewall.reason, 'INVALID_REPORT_FIELD');
  }
});
