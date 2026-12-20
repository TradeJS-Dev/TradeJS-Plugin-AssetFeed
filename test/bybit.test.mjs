import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bybitMentionsInput,
  bybitSentimentInput,
  createMentionFilter,
  createEntryGate,
  dataProviderEntries,
  diagnoseSpikes,
  listBybitSymbols,
  reportSpikes,
} from '../dist/index.js';

const day = 86400000;
const today = Math.floor(Date.now() / day) * day;
const [entry] = dataProviderEntries;
const mentions = entry.datasets.find(
  (d) => d.id === bybitMentionsInput(1).dataset,
);
const sentiment = entry.datasets.find(
  (d) => d.id === bybitSentimentInput.dataset,
);
const search = {
  success: true,
  data: [{ id: 1, symbol: 'BTC', name: 'Bitcoin', slug: 'bitcoin', rank: 1 }],
  meta: { next_cursor: null, prev_cursor: null, per_page: 10, has_more: false },
};
const series = {
  success: true,
  data: {
    asset: { class: 'crypto', identifier: 'bitcoin', name: 'Bitcoin' },
    kind: 'mentions',
    unit: 'mentions per day',
    days: 7,
    series: [
      { date: '2026-12-08', value: 1184 },
      { date: '2026-12-09', value: 1240 },
    ],
  },
  meta: null,
};
const ioFor = (reply) => ({
  async *read(request) {
    const bytes = new TextEncoder().encode(JSON.stringify(reply(request)));
    yield bytes.slice(0, 7);
    yield bytes.slice(7);
  },
});
const collect = (reply, symbol = 'BTCUSDT', ds = mentions, params = {}) =>
  Array.fromAsync(
    ds.collect(
      {
        subjects: [symbol],
        operation: 'sync',
        maxRequests: 5,
        from: Date.UTC(2026, 11, 8),
        to: Date.UTC(2026, 11, 10),
        params,
        signal: new AbortController().signal,
      },
      ioFor(reply),
    ),
  );

test('accepts the REST v2 directory array and chart example, with separate day limits', async () => {
  const [page] = await collect(({ resource, query }) => {
    if (resource === 'search') {
      assert.deepEqual(query, { query: 'BTC' });
      return search;
    }
    assert.deepEqual(query, {
      class: 'crypto',
      identifier: 'bitcoin',
      kind: 'mentions',
    });
    return series;
  });
  assert.equal(page.rows.length, 2);
  assert.deepEqual(page.rows[1].value, {
    amount: 1240,
    slug: 'bitcoin',
    assetId: 1,
  });
  assert.equal(page.rows[1].subject, 'BTCUSDT');
  for (const days of [3, 7, 14, 30, 90, 180, 365]) {
    assert.equal(mentions.parseParams({ days }).days, days);
    if (days <= 90) assert.equal(sentiment.parseParams({ days }).days, days);
    else assert.throws(() => sentiment.parseParams({ days }), /depth/);
  }
  for (const days of [0, 6, 365.5, '14', null])
    assert.throws(() => mentions.parseParams({ days }));
});

test('accepts only a unique exact ticker across all pages, rejecting partial or looping searches', async () => {
  const first = { ...search, meta: { has_more: true, next_cursor: 'next' } };
  const second = { ...search, data: [{ id: 2, symbol: 'BTC', slug: 'other' }] };
  await assert.rejects(
    collect(({ query }) => (query.cursor ? second : first)),
    /ambiguous/,
  );
  await assert.rejects(
    collect(() => ({ ...first, data: [] })),
    /repeated cursor/,
  );
  await assert.rejects(
    collect(() => ({ ...search, meta: { has_more: true } })),
    /pagination/,
  );
  await assert.rejects(
    collect(() => ({ ...search, meta: null })),
    /pagination/,
  );
  await assert.rejects(
    collect(() => search, 'ETHUSDT'),
    /Unmapped/,
  );
  await assert.rejects(
    collect(() => {
      throw Error('network');
    }, 'BTCUSDC'),
    /USDT/,
  );
  await assert.rejects(
    collect(({ resource }) =>
      resource === 'search'
        ? search
        : {
            ...series,
            data: {
              ...series.data,
              asset: { class: 'crypto', identifier: 'other' },
            },
          },
    ),
    /Wrong asset/,
  );
  await assert.rejects(
    collect(
      ({ resource }) =>
        resource === 'search'
          ? search
          : { success: true, data: { scope: 'asset', entity_id: 22 } },
      'BTCUSDT',
      sentiment,
    ),
    /scope/,
  );
});

test('resolves Bybit multiples but preserves numeric token names', async () => {
  for (const [symbol, ticker] of [
    ['1000PEPEUSDT', 'PEPE'],
    ['1000000MOGUSDT', 'MOG'],
    ['1INCHUSDT', '1INCH'],
  ]) {
    const slug = ticker.toLowerCase();
    const [page] = await collect(({ resource, query }) => {
      if (resource === 'search') {
        assert.equal(query.query, ticker);
        return { ...search, data: [{ id: 9, symbol: ticker, slug }] };
      }
      assert.equal(query.identifier, slug);
      return {
        ...series,
        data: { ...series.data, asset: { class: 'crypto', identifier: slug } },
      };
    }, symbol);
    assert.equal(page.rows[0].subject, symbol);
  }
});
test('paginates instruments, keeps only trading crypto USDT perpetuals and deduplicates', async () => {
  const btc = {
    status: 'Trading',
    contractType: 'LinearPerpetual',
    quoteCoin: 'USDT',
    settleCoin: 'USDT',
    symbol: 'BTCUSDT',
    baseCoin: 'BTC',
  };
  const list = [
    btc,
    { ...btc, status: 'PendingOpen' },
    { ...btc, symbol: 'XUSDT', baseCoin: 'X', marketRegion: 'US' },
    {
      ...btc,
      symbol: 'FOOUSDT',
      baseCoin: 'FOO',
      contractType: 'LinearFutures',
    },
    {
      ...btc,
      symbol: 'ETHUSDC',
      baseCoin: 'ETH',
      quoteCoin: 'USDC',
      settleCoin: 'USDC',
    },
  ];
  const symbols = await listBybitSymbols(
    ioFor(({ query }) => {
      assert.equal(query.category, 'linear');
      assert.equal(query.status, 'Trading');
      return {
        retCode: 0,
        result: query.cursor
          ? {
              nextPageCursor: '',
              list: [btc, { ...btc, symbol: 'SOLUSDT', baseCoin: 'SOL' }],
            }
          : { list, nextPageCursor: 'p2' },
      };
    }),
  );
  assert.deepEqual(symbols, ['BTCUSDT', 'SOLUSDT']);
});

const input = bybitMentionsInput(2);
const policy = { version: 1, minMentions: 100, spikeMultiplier: 3 };
const slice = {
  status: 'available',
  periodEnd: today - day,
  asOf: today,
  revisionHash: 'rev',
  values: { mentions1d: 120, mentionsBaseline: 40, mentionsMultiple: 3 },
};
test('binds an optional filter and detects inconsistent configurations rather than skipping D-2', async () => {
  const filter = createMentionFilter(input, policy, () => {});
  assert.equal(filter.dataInputs[0].mode, 'optional');
  assert.equal(
    filter.contextRequirements.dataProviders[0].dataset,
    input.dataset,
  );
  assert.throws(
    () =>
      createMentionFilter({ ...input, projectionVersion: 1 }, policy, () => {}),
    /mismatch/,
  );
  assert.throws(
    () =>
      createMentionFilter(input, { ...policy, projectionVersion: 1 }, () => {}),
    /mismatch/,
  );
  assert.throws(
    () =>
      createMentionFilter(
        { ...input, params: { baselineDays: 0 } },
        policy,
        () => {},
      ),
    /integer/,
  );
  assert.throws(() =>
    createEntryGate({ ...policy, minMentions: -1 }, () => {}),
  );
  const context = {
    decision: { orderPlan: {} },
    providers: { [input.dataset]: slice },
  };
  assert.equal((await createEntryGate(policy, () => {})(context)).allow, false);
  assert.equal((await filter.hooks.beforeEntryGate(context)).allow, false);
  await assert.rejects(
    createEntryGate({ ...policy, projectionVersion: 1 }, () => {})(context),
    /mismatch/,
  );
  await assert.rejects(
    filter.hooks.beforeEntryGate({ decision: context.decision }),
    /not bound/,
  );
  const missing = {
    ...context,
    providers: { [input.dataset]: { ...slice, status: 'unavailable' } },
  };
  assert.equal((await filter.hooks.beforeEntryGate(missing)).allow, true);
});
test('distinguishes missing observations and potential rejections by symbol', () => {
  const decision = {
    symbol: 'SOLUSDT',
    intent: 'new',
    inputs: { [input.dataset]: slice },
    snapshot: { hash: 'pinned' },
  };
  const items = [
    decision,
    { ...decision, intent: 'exit' },
    {
      ...decision,
      symbol: 'ETHUSDT',
      inputs: {
        [input.dataset]: {
          ...slice,
          status: 'partial',
          missing: { mentionsMultiple: 'zero_baseline' },
        },
      },
    },
    { ...decision, symbol: 'ETHUSDT', inputs: {} },
  ];
  const report = diagnoseSpikes(items, policy);
  assert.deepEqual(
    diagnoseSpikes(items, { ...policy, dataset: input.dataset }),
    report,
  );
  assert.equal(report.symbols, 2);
  assert.equal(report.coveredSymbols, 1);
  assert.equal(report.observations, 4);
  assert.equal(report.missingEntries, 2);
  assert.equal(report.bySymbol.ETHUSDT.missingEntries, 2);
  assert.equal(report.bySymbol.SOLUSDT.wouldReject, 1);
  assert.deepEqual(report.missingReasons, { zero_baseline: 1, not_bound: 1 });
  assert.deepEqual(report.summary, reportSpikes(items, policy));
  assert.equal(report.summary.entries, 1);
  assert.equal(report.summary.missing, 2);
});
test('never mixes daily observations for different AssetFeed identities', () => {
  const rows = [1, 2].map((n) => ({
    kind: 'period',
    subject: 'SOLUSDT',
    start: today - n * day,
    end: today - (n - 1) * day,
    availableAt: today,
    value: { amount: 50, slug: 'solana', assetId: n },
  }));
  const projected = mentions.project(
    { subject: 'SOLUSDT', asOf: today, rows },
    { baselineDays: 1 },
  );
  assert.equal(projected.status, 'unavailable');
});
