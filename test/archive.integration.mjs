import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('collects assetfeed in PostgreSQL and replays a pinned decision offline', async (t) => {
  // The host and plugin use only public package entry points. Run as a separate process.
  const plugin = resolve(import.meta.dirname, '..');
  const framework =
    process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT ||
    resolve(plugin, '../investing');
  const host = createRequire(join(framework, 'package.json'));
  const root = mkdtempSync(join(tmpdir(), 'tradejs-assetfeed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.PROJECT_CWD = root;
  process.env.PG_POOL_MAX = '1';
  process.env.PGOPTIONS = '-c search_path=pg_temp';
  const { closeTimescalePool } = host('@tradejs/infra/timescale/client');
  t.after(() => closeTimescalePool());
  const { collectProvider, createDataPlan, resolveDataFrame } = host(
    '@tradejs/node/dataProviders',
  );
  const { readProviderArchive } = host('@tradejs/infra/dataProviders');
  const scope = join(root, 'node_modules', '@tradejs');
  mkdirSync(scope, { recursive: true });
  symlinkSync(plugin, join(scope, 'plugin-assetfeed'), 'dir');
  symlinkSync(
    join(framework, 'node_modules', '@tradejs', 'types'),
    join(scope, 'types'),
    'dir',
  );
  const contract = join(root, 'host-contract.mts');
  copyFileSync(join(import.meta.dirname, 'host-contract.mts'), contract);
  execFileSync(
    process.execPath,
    [
      createRequire(import.meta.url).resolve('typescript/bin/tsc'),
      '--strict',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--noEmit',
      contract,
    ],
    { cwd: root, stdio: 'inherit' },
  );
  writeFileSync(
    join(root, 'tradejs.config.cjs'),
    "module.exports={dataProviders:['@tradejs/plugin-assetfeed']}",
  );

  const pkg = createRequire(join(root, 'package.json'))(
    '@tradejs/plugin-assetfeed',
  );
  const day = 86400000,
    today = Math.floor(Date.now() / day) * day;
  const signal = new AbortController().signal;
  const subject = 'bitcoin';
  const request = (input, overrides = {}) => ({
    projectRoot: root,
    dataset: input.dataset,
    params: input.params,
    subjects: [subject],
    operation: 'sync',
    maxRequests: 4,
    from: today - 10 * day,
    to: today,
    signal,
    ...overrides,
  });
  const archive = (q, snapshot) =>
    readProviderArchive({
      ...q,
      snapshot,
      subject,
      scope: snapshot.scope,
      schemaVersion: 1,
    });
  const read = async (input, snapshot, at, options = {}) => {
    const plan = await createDataPlan(root, 'BTCUSDT', undefined, {
      inputs: [input],
      snapshot,
      ...options,
    });
    const frame = await resolveDataFrame(plan, at);
    assert.deepEqual(frame.providers, {});
    assert.deepEqual(frame.signalDecision.inputs, {});
    return frame.decision;
  };
  const replay = async (input, decision, diagnostic = false) => {
    const count = http.mock.callCount();
    const again = await read(input, null, decision.asOf, {
      diagnostic,
      expected: new Map([[decision.asOf, decision]]),
    });
    assert.deepEqual(again, decision);
    assert.equal(http.mock.callCount(), count);
  };
  process.env.TRADEJS_DATA_ASSETFEED_API_KEY = 'fixture-only';
  const [input, sentiment] = pkg.observeInputs;
  const q = request(input, { from: today - 29 * day });
  const date = (t) => new Date(t).toISOString().slice(0, 10);
  let latest = 120;
  const http = t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    assert.equal(headers.get('Authorization'), 'Bearer fixture-only');
    assert.equal(url.host, 'api.assetfeed.com');
    if (url.pathname.endsWith('search_cryptos'))
      return Response.json({ results: [{ symbol: 'BTC', slug: 'bitcoin' }] });
    if (url.pathname.endsWith('get_market_index'))
      return Response.json({
        success: true,
        data: {
          scope: 'asset',
          as_of: date(today - day),
          series: [{ day: date(today - day), value: 0 }],
        },
      });
    return Response.json({
      success: true,
      data: {
        asset: { class: 'crypto', identifier: 'bitcoin' },
        kind: 'mentions',
        series: Array.from({ length: 30 }, (_, i) => ({
          date: date(today - i * day),
          value: i === 1 ? latest : 40,
        })),
      },
    });
  });
  const a = await collectProvider(q);
  assert.equal(a.updates, 29);
  const rows = (await archive(q, a.snapshot)).rows;
  const at = Math.max(...rows.map((r) => r.availableAt));
  assert.equal(
    (await read(input, a.snapshot, at - 1)).inputs[input.dataset].status,
    'unavailable',
  );
  const decision = await read(input, a.snapshot, at);
  const slice = decision.inputs[input.dataset];
  assert.equal(slice.values.mentionsMultiple, 3);
  const applied = { ...input, mode: 'required' };
  const manifest = {
    contextRequirements: {
      dataProviders: [
        {
          dataset: input.dataset,
          schemaVersion: 1,
          projectionVersion: 1,
          fields: Object.keys(slice.values),
        },
      ],
    },
  };
  const active = await resolveDataFrame(
    await createDataPlan(root, 'BTCUSDT', manifest, {
      inputs: [applied],
      snapshot: a.snapshot,
    }),
    at,
  );
  assert.equal(
    pkg.beforeEntryGate(
      active.providers[input.dataset],
      'new',
      { version: 1, minMentions: 100, spikeMultiplier: 3 },
      a.snapshot.hash,
    ).allow,
    false,
  );
  const unknown = await resolveDataFrame(
    await createDataPlan(root, '1000BTCUSDT', manifest, {
      inputs: [applied],
      snapshot: a.snapshot,
    }),
    at,
  );
  assert.equal(unknown.blocked, 'DATA_PROVIDER_UNAVAILABLE:' + input.dataset);
  latest = 99;
  const b = await collectProvider(q);
  assert.equal(b.updates, 1);
  const corrected = await read(input, b.snapshot, Date.now() + 100);
  assert.equal(corrected.inputs[input.dataset].values.mentions1d, 99);
  const c = await collectProvider(request(sentiment));
  assert.equal(
    (await read(sentiment, c.snapshot, Date.now() + 100)).inputs[
      sentiment.dataset
    ].values.sentimentIndex,
    0,
  );
  await replay(input, decision);
});
