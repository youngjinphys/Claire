import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, stat, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  REPORT_SCHEMA, EVENT_LIMIT, WINDOWS_FIREWALL_QUERY, windowsEventQuery,
  readNetwork, readFirewall, readWindowsEvents, collectHostObservation, saveHostObservation,
} from '../student/collect-host.mjs';

const T = Date.parse('2026-10-31T00:00:00.000Z');
const iface = () => ({ loopback: [{ family: 'IPv4', address: '127.0.0.1', internal: true, mac: 'do-not-export' }],
  eth0: [{ family: 'IPv6', address: 'fe80::1%eth0', internal: false, mac: 'secret' }] });
const dns = () => ['1.1.1.1'];

test('network reads only the Node runtime interfaces and DNS, never MAC or hostname', () => {
  const value = readNetwork({ networkInterfaces: iface, dnsServers: dns, clock: () => T });
  assert.equal(value.status, 'ok');
  assert.equal(value.interfaces.length, 2);
  assert.deepEqual(value.dns, ['1.1.1.1']);
  assert.equal(value.gateway.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(value), /do-not-export|secret|hostname|mac"/);
  assert.equal(value.measuredAt, '2026-10-31T00:00:00.000Z');
});
test('permission failures and network read errors fail closed, not 0 or firewall disabled', async () => {
  const err = Object.assign(new Error('Access denied: sensitive path'), { code: 'EACCES' });
  const denied = async () => { throw err; };
  const firewall = await readFirewall({ platform: 'win32', run: denied, clock: () => T });
  const logs = await readWindowsEvents({ platform: 'win32', run: denied, clock: () => T });
  assert.equal(firewall.status, 'unavailable'); assert.equal(firewall.reason, 'PERMISSION_DENIED');
  assert.equal(logs.status, 'unavailable');
  assert.equal(logs.system.warning, null);
  assert.equal(logs.application.error, null);
  assert.doesNotMatch(JSON.stringify({ firewall, logs }), /sensitive path/);
  const network = readNetwork({ networkInterfaces: () => { throw Error('private path'); }, dnsServers: dns, clock: () => T });
  assert.equal(network.status, 'partial');
  assert.equal(network.interfaces.length, 0);
  assert.equal(network.parts.interfaces.status, 'unavailable');
  assert.equal(network.parts.dns.status, 'ok');
  assert.deepEqual(network.dns, ['1.1.1.1']);
});
test('Windows fixed PowerShell scripts contain only read-only APIs and bounded 24h event filters', async () => {
  const commands = [];
  const run = async (file, args) => {
    commands.push({ file, args });
    assert.equal(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile','-NonInteractive','-Command']);
    assert.doesNotMatch(args[3], /\b(?:Set|New|Remove|Disable|Enable|Clear|Restart)-/iu);
    if (args[3].includes('Get-NetFirewallProfile')) return JSON.stringify({ profiles: [
      { Name: 'Domain', Enabled: true, DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
      { Name: 'Private', Enabled: 'False', DefaultInboundAction: 'NotConfigured', DefaultOutboundAction: 'Allow' },
      { Name: 'Public', Enabled: 'True', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
    ] });
    assert.match(args[3], /Get-WinEvent\s+-FilterHashtable/);
    assert.match(args[3], /-MaxEvents 2001/);
    assert.match(args[3], /Level=@\(2,3\)/);
    return JSON.stringify({ System: { status: 'ok', warning: 4, error: 2 }, Application: { status: 'ok', warning: 0, error: 5 } });
  };
  const report = await collectHostObservation({ platform: 'win32', env: {}, run, clock: () => T, networkInterfaces: iface, dnsServers: dns });
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.readOnly, true);
  assert.equal(report.firewall.status, 'ok');
  assert.equal(report.firewall.profiles[0].inbound, 'Block');
  assert.equal(report.firewall.profiles[1].enabled, false);
  assert.equal(report.firewall.profiles[2].enabled, true);
  assert.match(WINDOWS_FIREWALL_QUERY, /Enabled = \[string\]\$_\.Enabled/);
  assert.match(report.firewall.note, /ActiveStore.*현재 사용 중인 프로필/);
  assert.equal(report.windowsEvents.status, 'ok');
  assert.deepEqual(report.windowsEvents.system, { status: 'ok', warning: 4, error: 2 });
  assert.equal(report.windowsEvents.application.error, 5);
  assert.equal(report.windowsEvents.detection, false);
  assert.equal(Date.parse(report.windowsEvents.windowEnd) - Date.parse(report.windowsEvents.windowStart), 86_400_000);
  assert.equal(commands.length, 2);
});
test('Windows PowerShell uses the validated system directory with a fixed executable suffix', async () => {
  const cases = [
    { env: {}, expected: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` },
    { env: { SystemRoot: String.raw`D:\Windows` }, expected: String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` },
    { env: { windir: String.raw`E:\Windows Folder` }, expected: String.raw`E:\Windows Folder\System32\WindowsPowerShell\v1.0\powershell.exe` },
    { env: { SystemRoot: String.raw`D:\Windows`, windir: String.raw`E:\Windows` }, expected: String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` },
  ];
  for (const { env, expected } of cases) {
    const calls = [];
    const run = async (file, args) => {
      calls.push({ file, args });
      if (args[3].includes('Get-NetFirewallProfile')) return JSON.stringify({ profiles: [
        { Name: 'Domain', Enabled: 'True', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
        { Name: 'Private', Enabled: 'True', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
        { Name: 'Public', Enabled: 'True', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
      ] });
      return JSON.stringify({ System: { status: 'ok', warning: 0, error: 0 }, Application: { status: 'ok', warning: 0, error: 0 } });
    };
    const [firewall, events] = await Promise.all([
      readFirewall({ platform: 'win32', env, run, clock: () => T }),
      readWindowsEvents({ platform: 'win32', env, run, clock: () => T }),
    ]);
    assert.equal(firewall.status, 'ok');
    assert.equal(events.status, 'ok');
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.file, expected);
      assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    }
  }
});
test('invalid Windows system directories never launch either host query', async () => {
  const directories = [
    '', 'Windows', String.raw`C:Windows`, String.raw`\Windows`, String.raw`\\server\share\Windows`,
    String.raw`C:\Windows"`, String.raw`C:\Windows'`, 'C:\\Windows\n',
    String.raw`C:\Windows\..\Elsewhere`, String.raw`C:\Windows:stream`,
  ];
  for (const directory of directories) {
    let calls = 0;
    const options = { platform: 'win32', env: { SystemRoot: directory, windir: String.raw`C:\Windows` },
      clock: () => T, run: async () => { calls++; throw Error('query must not be launched'); } };
    const [firewall, events] = await Promise.all([readFirewall(options), readWindowsEvents(options)]);
    assert.equal(calls, 0);
    assert.equal(firewall.status, 'unavailable');
    assert.equal(firewall.reason, 'READ_FAILED');
    assert.equal(events.status, 'unavailable');
    assert.equal(events.reason, 'READ_FAILED');
    assert.equal(events.system.warning, null);
    assert.equal(events.application.error, null);
  }
});
test('Windows log cap does not misrepresent >=2001 results as an exact count', async () => {
  assert.match(windowsEventQuery(T - 86_400_000, T), /EVENT_LIMIT_EXCEEDED/);
  const data = await readWindowsEvents({ platform: 'win32', clock: () => T, run: async () => JSON.stringify({
    System: { status: 'partial', warning: null, error: null, reason: 'EVENT_LIMIT_EXCEEDED' },
    Application: { status: 'ok', warning: 0, error: 0 },
  }) });
  assert.equal(data.status, 'partial');
  assert.equal(data.system.warning, null);
  assert.equal(data.application.warning, 0);
  assert.equal(EVENT_LIMIT, 2000);
});
test('Windows malformed or uncertain event counts never become verified numbers', async () => {
  const log = await readWindowsEvents({ platform: 'win32', clock: () => T, run: async () => JSON.stringify({
    System: { status: 'ok', warning: -1, error: 0 },
    Application: { status: 'ok', warning: 0, error: 0 },
  }) });
  assert.equal(log.system.status, 'unavailable');
  assert.equal(log.system.warning, null);
  assert.equal(log.application.warning, 0);
  assert.equal(log.status, 'partial');
});
test('macOS Application Firewall is observed without sudo and Windows logs are inapplicable', async () => {
  const calls = [];
  const report = await collectHostObservation({ platform: 'darwin', clock: () => T, networkInterfaces: iface, dnsServers: dns,
    run: async (path, args) => { calls.push({ path, args }); return 'Firewall is enabled. (State = 1)'; } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { path: '/usr/libexec/ApplicationFirewall/socketfilterfw', args: ['--getglobalstate'] });
  assert.equal(report.firewall.state, 'enabled');
  assert.equal(report.windowsEvents.status, 'not_applicable');
  assert.equal(report.windowsEvents.system, null);
});
test('macOS firewall block-all state is enabled and only exact supported state values are accepted', async () => {
  for (const [value, expected] of [['0', 'disabled'], ['1', 'enabled'], ['2', 'enabled']]) {
    const result = await readFirewall({ platform: 'darwin', clock: () => T,
      run: async () => `Firewall state. (State = ${value})\n` });
    assert.equal(result.status, 'ok');
    assert.equal(result.state, expected);
  }
  for (const value of ['3', '-1', '10', '1.5', '2.5', '']) {
    const result = await readFirewall({ platform: 'darwin', clock: () => T,
      run: async () => `Firewall state. (State = ${value})\n` });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, 'FIREWALL_RESPONSE_INVALID');
    assert.equal(result.state, undefined);
  }
});
test('Linux read-only backend queries are independent; missing UFW cannot certify firewalld as all firewalls', async () => {
  const report = await collectHostObservation({ platform: 'linux', clock: () => T, networkInterfaces: iface, dnsServers: dns,
    run: async (path, args) => {
      if (path === '/usr/bin/firewall-cmd') { assert.deepEqual(args, ['--state']); return 'running\n'; }
      assert.equal(path, '/usr/sbin/ufw'); assert.deepEqual(args, ['status']);
      throw Object.assign(Error('missing'), { code: 'ENOENT' });
    } });
  assert.equal(report.firewall.status, 'partial');
  assert.equal(report.firewall.backends[0].state, 'running');
  assert.equal(report.firewall.reason, 'OTHER_BACKEND_UNVERIFIED');
  assert.deepEqual(report.firewall.failures, [{ backend: 'linux:ufw(status)', reason: 'COMMAND_NOT_FOUND' }]);
  assert.equal(report.windowsEvents.status, 'not_applicable');
});
test('a stopped firewalld is not mislabeled as system-wide firewall disabled', async () => {
  const state = await readFirewall({ platform: 'linux', clock: () => T,
    run: async file => { if (file.includes('firewall-cmd')) throw Object.assign(Error('stopped'), { code: 252, output: 'not running\n' }); return 'Status: active\n'; } });
  assert.equal(state.status, 'ok');
  assert.deepEqual(state.backends.map(b => b.state), ['not-running', 'enabled']);
});
test('non-root Linux ufw stderr diagnostic is classified as PERMISSION_DENIED', async () => {
  const state = await readFirewall({ platform: 'linux', clock: () => T,
    run: async file => {
      if (file.includes('firewall-cmd')) throw Object.assign(Error('missing'), { code: 'ENOENT' });
      throw Object.assign(Error('Command failed'), { code: 1, output: 'ERROR: You need to be root to run this script\n' });
    } });
  assert.equal(state.status, 'unavailable');
  assert.equal(state.reason, 'PERMISSION_DENIED');
  assert.equal(state.source, 'linux:firewalld+ufw');
});
test('Linux query subprocesses receive a stable locale without changing inherited environment', async t => {
  const inherited = { ...process.env, LC_ALL: 'bs_BA.UTF-8', LANG: 'bs_BA.UTF-8', LANGUAGE: 'bs' };
  const originalLocale = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE };
  const calls = [];
  let scenario;
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    calls.push({ file, args, options });
    const english = ['LC_ALL', 'LANG', 'LANGUAGE'].every(key => options.env?.[key] === 'C');
    if (file === '/usr/bin/firewall-cmd') {
      if (scenario.firewalld === 'missing') callback(Object.assign(Error('fixture missing'), { code: 'ENOENT' }), '', '');
      else if (scenario.firewalld === 'stopped') callback(Object.assign(Error('fixture stopped'), { code: 252 }), 'not running\n', '');
      else callback(null, 'running\n', '');
    } else if (scenario.ufw === 'denied') {
      callback(Object.assign(Error('fixture denied'), { code: 1 }), '', english
        ? 'ERROR: You need to be root to run this script\n' : 'ERROR: Trebaš biti root da pokreneš ovu skriptu\n');
    } else callback(null, english ? 'Status: inactive\n' : 'Status:neaktivno\n', '');
  });
  syncBuiltinESMExports();
  try {
    for (scenario of [
      { firewalld: 'running', ufw: 'denied', expected: 'partial' },
      { firewalld: 'missing', ufw: 'denied', expected: 'unavailable' },
      { firewalld: 'stopped', ufw: 'inactive', expected: 'ok' },
    ]) {
      const result = await readFirewall({ platform: 'linux', env: inherited, clock: () => T });
      assert.equal(result.status, scenario.expected);
      if (scenario.ufw === 'denied') {
        assert.equal(result.failures.find(row => row.backend === 'linux:ufw(status)').reason, 'PERMISSION_DENIED');
        assert.equal(result.reason, scenario.expected === 'partial' ? 'OTHER_BACKEND_UNVERIFIED' : 'PERMISSION_DENIED');
      } else assert.deepEqual(result.backends.map(row => row.state), ['not-running', 'disabled']);
    }
    assert.equal(calls.length, 6);
    for (const { file, args, options } of calls) {
      assert.ok(['/usr/bin/firewall-cmd', '/usr/sbin/ufw'].includes(file));
      assert.deepEqual(args, file === '/usr/bin/firewall-cmd' ? ['--state'] : ['status']);
      assert.equal(options.shell, false);
      assert.equal(options.timeout, 8000);
      assert.equal(options.maxBuffer, 64 * 1024);
      assert.equal(options.env === inherited, false, 'child environment is copied');
      for (const key of ['LC_ALL', 'LANG', 'LANGUAGE']) assert.equal(options.env[key], 'C');
      assert.deepEqual(Object.keys(options.env).sort(), Object.keys(inherited).sort());
      for (const key of Object.keys(inherited)) if (!['LC_ALL', 'LANG', 'LANGUAGE'].includes(key)) {
        assert.equal(options.env[key] === inherited[key], true, 'other inherited variables are preserved');
      }
    }
    assert.deepEqual([inherited.LC_ALL, inherited.LANG, inherited.LANGUAGE], ['bs_BA.UTF-8', 'bs_BA.UTF-8', 'bs']);
    assert.deepEqual({ LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE }, originalLocale);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
test('Windows and macOS subprocesses retain their existing environment behavior', async t => {
  const calls = [];
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    calls.push({ file, options });
    callback(null, file.endsWith('socketfilterfw') ? 'Firewall is enabled. (State = 2)\n'
      : args[3].includes('Get-NetFirewallProfile') ? JSON.stringify({ profiles: [
        { Name: 'Domain', Enabled: 'True', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' },
      ] }) : JSON.stringify({ System: { status: 'ok', warning: 0, error: 0 }, Application: { status: 'ok', warning: 0, error: 0 } }), '');
  });
  syncBuiltinESMExports();
  try {
    const options = { env: { SystemRoot: String.raw`D:\Windows`, LANGUAGE: 'bs' }, clock: () => T };
    assert.equal((await readFirewall({ ...options, platform: 'win32' })).status, 'partial');
    assert.equal((await readWindowsEvents({ ...options, platform: 'win32' })).status, 'ok');
    assert.equal((await readFirewall({ ...options, platform: 'darwin' })).state, 'enabled');
    assert.equal(calls.length, 3);
    for (const { options } of calls) {
      assert.equal(Object.hasOwn(options, 'env'), false);
      assert.equal(options.shell, false);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
test('local report is saved only to a new private temporary folder, without overwriting existing files', async () => {
  const dest = await mkdtemp(join(tmpdir(), 'claire-test-parent-'));
  try {
    const report = await collectHostObservation({ platform: 'linux', clock: () => T,
      networkInterfaces: iface, dnsServers: dns, run: async () => { throw Object.assign(Error('missing'), { code: 'ENOENT' }); } });
    const path = await saveHostObservation(report, { folder: dest });
    assert.ok(path.startsWith(dest));
    assert.equal(basename(path), 'observation.json');
    const loaded = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(loaded.schema, REPORT_SCHEMA);
    assert.equal(loaded.windowsEvents.detection, false);
    const info = await stat(path);
    if (process.platform !== 'win32') assert.equal(info.mode & 0o077, 0);
    assert.equal(await readFile(path, 'utf8').then(text => text.includes('do-not-export')), false);
  } finally { await rm(dest, { recursive: true, force: true }); }
});
test('the actual runner can collect its own user-mode report without changing OS settings', { timeout: 30000 }, async () => {
  const sampled = await collectHostObservation();
  assert.equal(sampled.schema, REPORT_SCHEMA);
  assert.equal(sampled.readOnly, true);
  assert.equal(sampled.scope, 'local-node-runtime');
  assert.ok(Number.isFinite(Date.parse(sampled.producedAt)));
  for (const name of ['network','firewall','windowsEvents']) {
    assert.ok(['ok','partial','unavailable','not_applicable'].includes(sampled[name].status));
    assert.ok(Number.isFinite(Date.parse(sampled[name].measuredAt)));
  }
  assert.equal(sampled.windowsEvents.detection,false);
  if (process.platform !== 'win32') assert.equal(sampled.windowsEvents.status,'not_applicable');
  if (sampled.windowsEvents.status === 'unavailable') {
    assert.notEqual(sampled.windowsEvents.system?.warning,0);
    assert.notEqual(sampled.windowsEvents.application?.error,0);
  }
});

test('incomplete Windows profile reads and unconfigured Enabled never imply a complete enabled policy', async () => {
  const profile = { Name: 'Domain', Enabled: 'NotConfigured', DefaultInboundAction: 'Block', DefaultOutboundAction: 'Allow' };
  const sample = await readFirewall({ platform: 'win32', clock: () => T, run: async () => JSON.stringify({ profiles: [profile] }) });
  assert.equal(sample.status, 'partial');
  assert.equal(sample.reason, 'FIREWALL_PROFILE_INCOMPLETE');
  assert.equal(sample.profiles[0].enabled, null);
  const denied = await readFirewall({ platform: 'win32', clock: () => T, run: async () => { throw Error('Access is denied'); } });
  assert.equal(denied.reason, 'PERMISSION_DENIED');
});

test('network feeds fail independently and an empty successful resolver result is not a failed read', () => {
  const sample = readNetwork({ networkInterfaces: iface, dnsServers: () => { throw Error('fixture'); }, clock: () => T });
  assert.equal(sample.status, 'partial');
  assert.equal(sample.interfaces.length, 2);
  assert.equal(sample.parts.interfaces.status, 'ok');
  assert.equal(sample.parts.dns.reason, 'NETWORK_DNS_READ_FAILED');
  const empty = readNetwork({ networkInterfaces: iface, dnsServers: () => [], clock: () => T });
  assert.equal(empty.parts.dns.status, 'ok');
  assert.deepEqual(empty.dns, []);
  const neither = readNetwork({ networkInterfaces: () => { throw Error('fixture'); }, dnsServers: () => { throw Error('fixture'); }, clock: () => T });
  assert.equal(neither.status, 'unavailable');
  assert.equal(neither.parts.interfaces.status, 'unavailable');
  assert.equal(neither.parts.dns.status, 'unavailable');
});
