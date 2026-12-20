import test from 'node:test';
import assert from 'node:assert/strict';
import * as pkg from '../dist/index.js';
const [entry] = pkg.dataProviderEntries;
const day = 86400000;
const today = Math.floor(Date.now() / day) * day;
async function collect(ds, answer, options = {}) {
  const q = {
    from: today - 10 * day,
    to: today,
    operation: 'sync',
    params: {},
    maxRequests: 4,
    subjects: ['global'],
    signal: new AbortController().signal,
    ...options,
  };
  const io = {
    async *read(request) {
      const data = await answer(request);
      const bytes = new TextEncoder().encode(JSON.stringify(data));
      yield bytes.slice(0, 7);
      yield bytes.slice(7);
    },
  };
  return (await Array.fromAsync(ds.collect(q, io)))[0];
}
function observed(rows, at) {
  return rows.map((r) => ({
    ...r,
    observedAt: at,
    availableAt: Math.max(at, r.availableAt ?? 0),
  }));
}

const [mentions, sentiment] = entry.datasets;
const date = (i) => new Date(today - i * day).toISOString().slice(0, 10);
const options = { from: today - 29 * day, subjects: ['bitcoin'] };
const amount = (v = 120, base = 40) =>
  Array.from({ length: 30 }, (_, i) => ({
    date: date(i),
    value: i === 1 ? v : base,
  }));
const series =
  (data) =>
  ({ resource, query }) =>
    resource === 'search'
      ? query.cursor
        ? {
            success: true,
            data: [{ id: 1, symbol: 'BTC', slug: 'bitcoin' }],
            meta: { next_cursor: null, has_more: false },
          }
        : {
            success: true,
            data: [{ id: 2, symbol: 'BTC', slug: 'other' }],
            meta: { next_cursor: 'p2', has_more: true },
          }
      : {
          success: true,
          data: { asset: { class: 'crypto', identifier: 'bitcoin' }, ...data },
        };
const policy = { minMentions: 100, spikeMultiplier: 3, version: 1 };
const delayedPolicy = { ...policy, projectionVersion: 2 };
const at = today + 1800000;
function project(ds, rows, asOf = at, p = {}) {
  const x = ds.project({ asOf, subject: 'bitcoin', rows }, p);
  return {
    asOf,
    revisionHash: 'rev',
    status: x.status ?? (x.missing ? 'partial' : 'available'),
    ...x,
  };
}
test('opts into D-2 without changing the default jobs or observing both feeds', () => {
  const delayed = pkg.mentionsInput(2);
  assert.deepEqual(
    pkg.observeInputs.map(({ dataset, projectionVersion, mode }) => [
      dataset,
      projectionVersion,
      mode,
    ]),
    [
      ['assetfeed.mentions', 1, 'observe'],
      ['assetfeed.sentiment', 1, 'observe'],
    ],
  );
  assert.deepEqual(pkg.mentionsInput(1), pkg.observeInputs[0]);
  assert.deepEqual(delayed, {
    ...pkg.observeInputs[0],
    dataset: 'assetfeed.mentionsD2',
    schemaVersion: 1,
    projectionVersion: 2,
    mode: 'observe',
  });
  for (const version of [undefined, 2]) {
    const { jobs } = pkg.planCollection(['BTCUSDT'], today, version);
    assert.deepEqual(
      jobs.map((job) => job.dataset),
      [
        version === 2 ? delayed.dataset : 'assetfeed.mentions',
        'assetfeed.sentiment',
      ],
    );
  }
  assert.throws(() => pkg.mentionsInput(3));
});

test('a paid summary is usable on receipt, with noon UTC as the diagnostic estimate', async () => {
  const noon = today + day / 2;
  const answer = series({ series: amount() });
  const page = await collect(mentions, answer, {
    ...options,
    operation: 'backfill',
    params: { reconstructionDelayMs: day / 2 },
  });
  assert.equal(page.rows[0].provenance, 'reconstructed');
  assert.equal(page.rows[0].availableAt, noon);
  assert.equal(project(mentions, page.rows, noon - 1).status, 'stale');
  const gate = pkg.createEntryGate(policy, () => {});
  const check = (rows, time) =>
    gate({
      decision: { orderPlan: {} },
      providers: { [mentions.id]: project(mentions, rows, time) },
    });
  assert.equal((await check(page.rows, noon - 1)).allow, true);
  assert.equal((await check(page.rows, noon)).allow, false);
  const live = await collect(mentions, answer, options);
  const early = observed(live.rows, noon - 60000);
  assert.equal((await check(early, noon - 1)).allow, false);
  const late = observed(live.rows, noon + 60000);
  assert.equal((await check(late, noon)).allow, true);
  assert.equal((await check(late, noon + 60000)).allow, false);
});

test('a 24h delay leaves D-1 missing and exposes exactly D-2 with its own baseline', async () => {
  const delayed = entry.datasets.find((d) => d.id === 'assetfeed.mentionsD2');
  assert.ok(delayed);
  const history = Array.from({ length: 30 }, (_, i) => ({
    date: date(i + 1),
    value: i === 1 ? 120 : 40,
  }));
  const page = await collect(delayed, series({ series: history }), {
    ...options,
    from: today - 30 * day,
    operation: 'backfill',
    params: { reconstructionDelayMs: day },
  });
  assert.equal(page.rows[1].availableAt, today);
  const rows = page.rows;
  const end = today + day - 1;
  assert.equal(project(mentions, rows, end).status, 'stale');
  const bothVisible = rows.map((row) => ({ ...row, availableAt: today }));
  assert.equal(project(mentions, bothVisible, end).values.mentions1d, 40);
  assert.equal(project(delayed, bothVisible, end).values.mentions1d, 120);
  const slice = project(delayed, rows, today);
  assert.equal(slice.periodEnd, today - day);
  assert.deepEqual(slice.values, {
    mentions1d: 120,
    mentionsBaseline: 40,
    mentionsMultiple: 3,
  });
  assert.throws(() => pkg.beforeEntryGate(slice, 'new', policy), /mismatch/);
  assert.equal(pkg.beforeEntryGate(slice, 'new', delayedPolicy).allow, false);
  const inputs = {
    [mentions.id]: project(mentions, rows, end),
    [delayed.id]: project(delayed, rows, end),
  };
  const audit = [];
  const gate = pkg.createEntryGate(delayedPolicy, (record) => {
    audit.push(record);
  });
  const decision = { orderPlan: {} };
  assert.equal((await gate({ providers: inputs, decision })).allow, false);
  assert.equal(audit[0].date, date(2));
  assert.equal(audit[0].projectionVersion, 2);
  await assert.rejects(
    gate({
      providers: { [mentions.id]: slice },
      decision,
    }),
    /mismatch/,
  );
  const item = {
    symbol: 'BTCUSDT',
    intent: 'new',
    inputs,
    snapshot: { hash: 'pinned' },
  };
  assert.equal(pkg.reportSpikes([item], delayedPolicy).wouldReject, 1);
  assert.throws(() => pkg.reportSpikes([item], policy), /mismatch/);
  assert.equal(
    pkg.reportSpikes([item], { ...policy, projectionVersion: 1 }).missing,
    1,
  );
  const next = project(delayed, rows, today + day);
  assert.equal(next.values.mentions1d, 40);
  assert.equal(
    (await gate({ providers: { [delayed.id]: next }, decision })).allow,
    true,
  );
  assert.equal(audit.length, 1);
  assert.equal(project(delayed, rows.slice(2), end).status, 'stale');
  assert.equal(project(delayed, rows.slice(0, -1), end).status, 'partial');
});

test('checks directory pages, ignores the open day and gates only a fresh entry', async () => {
  const page = await collect(mentions, series({ series: amount() }), options);
  assert.equal(page.rows.length, 29);
  const rows = observed(page.rows, today + 17 * 60000);
  assert.notEqual(
    project(mentions, rows, today + 15 * 60000).status,
    'available',
  );
  const slice = project(mentions, rows);
  assert.deepEqual(slice.values, {
    mentions1d: 120,
    mentionsBaseline: 40,
    mentionsMultiple: 3,
  });
  const result = pkg.beforeEntryGate(slice, 'new', policy, 'pinned');
  assert.equal(result.allow, false);
  assert.equal(result.reason, 'ASSETFEED_MENTION_SPIKE');
  assert.equal(result.audit.date, date(1));
  assert.equal(result.audit.snapshotId, 'pinned');
  for (const kind of ['increase', 'protect', 'exit', 'skip'])
    assert.equal(pkg.beforeEntryGate(slice, kind, policy).allow, true);
  const later = project(mentions, rows, at + day);
  assert.equal(later.status, 'stale');
  assert.equal(pkg.beforeEntryGate(later, 'new', policy).allow, true);
  const evidence = (intent) => ({
    symbol: 'BTCUSDT',
    intent,
    inputs: { [mentions.id]: slice },
    snapshot: { hash: 'a' },
  });
  assert.deepEqual(
    pkg.reportSpikes(
      [evidence('new'), evidence('exit'), evidence('new')],
      policy,
    ),
    { days: 1, spikes: 1, share: 1, entries: 2, wouldReject: 2, missing: 0 },
  );
});
test('keeps the minimum, an incomplete baseline and a zero mean separate', async () => {
  for (const data of [
    amount(20, 2).slice(1),
    amount(120, 0),
    amount().filter((_, i) => i !== 10),
  ]) {
    const page = await collect(mentions, series({ series: data }), options);
    const slice = project(mentions, observed(page.rows, today));
    assert.equal(
      slice.values.mentionsMultiple,
      data[0].value === 20 ? 10 : null,
    );
    assert.equal(pkg.beforeEntryGate(slice, 'new', policy).allow, true);
  }
});
test('sentiment retains zero and missing separately and never falls back to the market', async () => {
  for (const v of [0, null]) {
    const page = await collect(
      sentiment,
      series({
        scope: 'asset',
        as_of: date(1),
        series: [{ day: date(1), value: v }],
      }),
      options,
    );
    assert.equal(
      project(sentiment, observed(page.rows, today)).values.sentimentIndex,
      v,
    );
  }
  for (const data of [
    { scope: 'market', series: [] },
    { scope: 'asset', as_of: date(2), series: [{ day: date(1), value: 4 }] },
    { scope: 'asset', as_of: date(1), series: [{ day: date(1), value: 101 }] },
  ])
    await assert.rejects(collect(sentiment, series(data), options));
});
test('rejects ambiguous identity, unverified symbols, duplicates and unbounded history', async () => {
  assert.deepEqual(
    pkg.planCollection(['BTCUSDT', '1000BTCUSDT', 'UNKNOWN'], Date.now())
      .unmapped,
    ['1000BTCUSDT', 'UNKNOWN'],
  );
  await assert.rejects(
    collect(
      mentions,
      () => ({
        success: true,
        data: Array(2).fill({ id: 1, slug: 'bitcoin', symbol: 'BTC' }),
      }),
      options,
    ),
    /ambiguous/,
  );
  await assert.rejects(
    collect(mentions, series({ series: amount() }), {
      ...options,
      maxRequests: 2,
    }),
    /budget/,
  );
  await assert.rejects(
    collect(mentions, series({ series: [...amount(), amount()[2]] }), options),
    /Duplicate/,
  );
  await assert.rejects(
    collect(mentions, series({ series: amount(-1) }), options),
  );
  await assert.rejects(
    collect(mentions, series({ series: amount() }), {
      ...options,
      operation: 'backfill',
    }),
    /delay/i,
  );
  const page = await collect(mentions, series({ series: amount() }), {
    ...options,
    operation: 'backfill',
    params: { reconstructionDelayMs: 3600000 },
  });
  assert.equal(page.rows[0].availableAt, today + 3600000);
  assert.equal(page.rechecks, undefined);
  assert.throws(() => mentions.parseParams({ baselineDays: 0 }));
});
test('the explicit strategy hook records the rejected snapshot and rechecks the confirmation frame', async () => {
  const audit = [];
  const gate = pkg.createEntryGate(policy, (a) => {
    audit.push(a);
  });
  const page = await collect(mentions, series({ series: amount() }), options);
  const slice = project(mentions, observed(page.rows, today));
  const context = {
    decision: {
      orderPlan: {},
      signal: { dataDecision: { snapshot: { hash: 'original' } } },
    },
    providers: { [mentions.id]: slice },
  };
  assert.equal((await gate(context)).allow, false);
  assert.equal(audit[0].snapshotId, 'original');
  context.decision.orderPlan.positionIntent = 'increase';
  assert.equal((await gate(context)).allow, true);
  context.decision.orderPlan.positionIntent = 'open';
  context.providers[mentions.id] = project(
    mentions,
    observed(page.rows, today),
    today + day,
  );
  assert.equal((await gate(context)).allow, true);
  assert.equal(audit.length, 1);
});
