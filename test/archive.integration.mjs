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
  const {
    collectProvider,
    createDataPlan,
    resolveDataFrame,
    providerCoverage,
  } = host('@tradejs/node/dataProviders');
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
  let free = false;
  let eth = false;
  const http = t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    assert.equal(headers.get('Authorization'), 'Bearer fixture-only');
    assert.equal(url.host, 'api.assetfeed.com');
    if (url.pathname.endsWith('search_cryptos'))
      return Response.json({
        success: true,
        data: eth
          ? [{ id: 2, symbol: 'ETH', slug: 'ethereum' }]
          : [{ id: 1, symbol: 'BTC', slug: 'bitcoin' }],
        meta: { next_cursor: null, has_more: false },
      });
    if (url.pathname.endsWith('get_market_index'))
      return Response.json({
        success: true,
        data: {
          scope: 'asset',
          entity_id: 1,
          as_of: date(today - day),
          series: [{ day: date(today - day), value: 0 }],
        },
      });
    if (eth) {
      assert.equal(url.searchParams.get('identifier'), 'ethereum');
      assert.equal(url.searchParams.has('days'), false);
    }
    return Response.json({
      success: true,
      data: {
        asset: { class: 'crypto', identifier: eth ? 'ethereum' : 'bitcoin' },
        kind: 'mentions',
        series: Array.from({ length: 30 }, (_, i) => ({
          date: date(today - (i + (free ? 2 : 0)) * day),
          value: i === (free ? 0 : 1) ? latest : 40,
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
  const manifest = ({ dataset, schemaVersion, projectionVersion }) => ({
    contextRequirements: {
      dataProviders: [
        {
          dataset,
          schemaVersion,
          projectionVersion,
          fields: Object.keys(slice.values),
        },
      ],
    },
  });
  const plan = (binding, snapshot, mode, symbol = 'BTCUSDT') =>
    createDataPlan(root, symbol, manifest(binding), {
      inputs: [{ ...binding, mode }],
      snapshot,
    });
  const optional = await plan(input, a.snapshot, 'optional');
  const missing = await resolveDataFrame(optional, at - 1);
  assert.equal(missing.blocked, undefined);
  assert.equal(missing.providers[input.dataset].status, 'unavailable');
  const required = await plan(input, a.snapshot, 'required');
  assert.equal(
    (await resolveDataFrame(required, at - 1)).blocked,
    'DATA_PROVIDER_UNAVAILABLE:' + input.dataset,
  );
  const active = await resolveDataFrame(required, at);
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
    await plan(input, a.snapshot, 'required', '1000BTCUSDT'),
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

  free = true;
  latest = 120;
  const delayed = pkg.mentionsInput(2);
  const delayedRequest = request(delayed, {
    from: today - 30 * day,
    to: today - day,
  });
  const estimate = await collectProvider({
    ...delayedRequest,
    operation: 'backfill',
    params: { reconstructionDelayMs: day },
  });
  const end = today + day - 1;
  const regular = await read(delayed, estimate.snapshot, end);
  assert.equal(regular.inputs[delayed.dataset].status, 'unavailable');
  const diagnostic = await read(delayed, estimate.snapshot, today, {
    diagnostic: true,
  });
  assert.equal(diagnostic.inputs[delayed.dataset].values.mentionsMultiple, 3);
  const observed = await collectProvider(delayedRequest);
  const delayedPlan = await plan(delayed, observed.snapshot, 'optional');
  const frame = await resolveDataFrame(delayedPlan, end);
  const delayedSlice = frame.providers[delayed.dataset];
  assert.equal(delayedSlice.status, 'available');
  assert.equal(delayedSlice.periodEnd, today - day);
  assert.equal(delayedSlice.values.mentionsMultiple, 3);
  const next = await resolveDataFrame(delayedPlan, end + 1);
  assert.equal(next.blocked, undefined);
  assert.equal(next.providers[delayed.dataset].status, 'stale');
  await replay(delayed, diagnostic, true);

  eth = true;
  const state = pkg.newState(today);
  const result = await pkg.collectDue(
    {
      collect: collectProvider,
      coverage: providerCoverage,
      save: async () => {},
      now: Date.now,
    },
    {
      projectRoot: root,
      symbols: ['ETHUSDT'],
      plan: 'free',
      maxRequests: 5,
      signal,
    },
    state,
  );
  assert.equal(result.charged, 2);
  assert.equal(result.complete, 1, JSON.stringify(result.status));
  const ethInput = pkg.bybitMentionsInput(2);
  const filter = pkg.createMentionFilter(
    ethInput,
    { version: 1, minMentions: 100, spikeMultiplier: 3 },
    () => {},
  );
  const ethPlan = await createDataPlan(root, 'ETHUSDT', filter, {
    inputs: filter.dataInputs,
    snapshot: result.snapshot,
  });
  const count = http.mock.callCount();
  const decisionFrame = await resolveDataFrame(ethPlan, end);
  assert.equal(
    decisionFrame.providers[ethInput.dataset].values.mentionsMultiple,
    3,
  );
  const outcome = await filter.hooks.beforeEntryGate({
    providers: decisionFrame.providers,
    decision: {
      orderPlan: {},
      signal: { dataDecision: decisionFrame.signalDecision },
    },
  });
  assert.equal(outcome.allow, false);
  assert.equal(outcome.audit.snapshotId, result.snapshot.hash);
  const offline = await createDataPlan(root, 'ETHUSDT', filter, {
    inputs: filter.dataInputs,
    expected: new Map([[end, decisionFrame.decision]]),
  });
  assert.deepEqual(
    (await resolveDataFrame(offline, end)).decision,
    decisionFrame.decision,
  );
  assert.equal(http.mock.callCount(), count);
});
