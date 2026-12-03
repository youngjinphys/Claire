import assert from 'node:assert/strict';
import { test } from 'node:test';
import config from '../aleph.config.json' with {type: 'json'};
import { createOperationsHandler } from '../api/ops.js';
import { checkLiveIdentity } from '../scripts/verify-live-identity.mjs';
import { runAttackChecks } from '../src/attack-check.mjs';

const commit = 'a'.repeat(40);
const manifest = {...config, schema: 'aleph.defense.deployment.v1', commit};

for (const [label, header, expected] of [
  ['standalone', 'no-store', true],
  ['after a quoted extension', 'private, x-mode="a, b", \tNO-STORE , max-age=0', true],
  ['before a quoted extension', 'no-store, x-mode="a, b"', true],
  ['missing', null, false],
  ['similar name', 'x-no-store', false],
  ['extension value', 'x-mode=no-store', false],
  ['quoted comma', 'x-mode="private, no-store, elsewhere"', false],
  ['escaped quote', 'x-mode="quoted\\", no-store, value"', false],
  ['unclosed quote', 'x-mode="unfinished, no-store', false],
  ['argument', 'no-store=yes', false],
]) {
  test('cache evidence across operations, identity and student checks: ' + label, async () => {
    const headers = header === null ? {} : {'cache-control': header};
    const fetchImpl = async (url, init) => {
      if (init.method === 'HEAD') return new Response(null, {headers});
      const path = new URL(url).pathname;
      if (path === '/aleph.json') return Response.json(manifest, {headers});
      if (path === '/data.json') return Response.json({notes: []}, {headers});
      return Response.json({}, {status: 404, headers});
    };
    const handler = createOperationsHandler({fetchImpl, env: {VERCEL_GIT_COMMIT_SHA: commit}});
    let snapshot;
    await handler({method: 'GET', headers: {}}, {
      setHeader() {}, status() { return this; }, json(body) { snapshot = body; },
    });
    assert.equal(snapshot.records.find(row => row.id === 'static_redaction').outcome,
      expected ? 'verified' : 'failed');
    const identity = await checkLiveIdentity({config, expectedCommit: commit, fetchImpl});
    assert.equal(identity.status, expected ? 'verified' : 'unverifiable');
    const checks = await runAttackChecks(config, {fetchImpl});
    const staticCheck = checks.find(row => row.attackId === 'stage12_static_data_redaction');
    assert.match(staticCheck.observed, expected ? /정적 메모 빈 배열/u : /미확인/u);
    const early = await runAttackChecks({...config, step: 2}, {fetchImpl});
    const earlyStatic = early.find(row => row.attackId === 'static_note_copy_removed');
    assert.match(earlyStatic.observed, expected ? /표시 없음/u : /검증 실패/u);
    assert.doesNotMatch(JSON.stringify(early), /x-mode|x-no-store/u);
  });
}
