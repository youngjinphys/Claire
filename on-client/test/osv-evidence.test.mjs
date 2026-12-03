import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPackageQueries, createOsvClient } from '../src/vulnerabilities/osv.mjs';

test('only a node_modules directory segment identifies an installed npm dependency', () => {
  const packages = {};
  function add(path, name, alias = false) {
    const file = name.split('/').at(-1);
    packages[path] = {
      ...(alias ? { name } : {}),
      version: '1.0.0',
      resolved: `https://registry.npmjs.org/${name}/-/${file}-1.0.0.tgz`,
    };
  }
  add('node_modules/example', 'example');
  add('packages/app/node_modules/@scope/scoped', '@scope/scoped');
  add('node_modules/example/node_modules/alias', 'nested', true);
  add('archive_node_modules/copy', 'copy');
  add('node_modules/example/old_node_modules/snapshot', 'snapshot');
  const result = buildPackageQueries({ lockfileVersion: 3, packages }, {
    approvedPublicPackages: ['example', '@scope/scoped', 'nested', 'copy', 'snapshot'],
  });
  assert.deepEqual(result.queries.map(query => query.package.name), ['example', '@scope/scoped', 'nested']);
  assert.deepEqual(result.excluded, { unsupported: 2, invalid: 0, unapproved: 0 });
});

test('duplicate OSV observations retain the latest source timestamp including fractional seconds', async () => {
  const latest = '2026-01-01T09:00:00.123450001+09:00';
  const stamps = ['2026-01-01T00:00:00.12345Z', latest, '2025-12-31T19:00:00.123450000-05:00'];
  let pages = 0;
  const client = createOsvClient({ fetchImpl: async () => {
    const modified = stamps[pages++];
    return Response.json({ results: [{
      vulns: [{ id: 'OSV-EXAMPLE', modified }],
      ...(pages < stamps.length ? { next_page_token: String(pages) } : {}),
    }] });
  } });
  const [row] = await client.lookupPackages([{ package: { name: 'example', ecosystem: 'npm' }, version: '1.0.0' }]);
  assert.equal(pages, stamps.length);
  assert.equal(row.status, 'known_vulnerabilities');
  assert.deepEqual(row.vulnerabilities, [{ id: 'OSV-EXAMPLE', modified: latest }]);
});
