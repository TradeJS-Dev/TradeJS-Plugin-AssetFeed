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
        ? { results: [{ symbol: 'BTC', slug: 'bitcoin' }] }
        : {
            success: true,
            data: { results: [{ symbol: 'BTC', slug: 'other' }] },
            meta: { next_cursor: 'p2' },
          }
      : {
          success: true,
          data: { asset: { class: 'crypto', identifier: 'bitcoin' }, ...data },
        };
const policy = { minMentions: 100, spikeMultiplier: 3, version: 1 };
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
      () => ({ results: Array(2).fill({ slug: 'bitcoin', symbol: 'BTC' }) }),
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
