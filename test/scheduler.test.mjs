import test from 'node:test';
import assert from 'node:assert/strict';
import { collectDue, newState, schedule } from '../dist/index.js';
const day = 86400000;
const today = Date.UTC(2026, 11, 20);
function setup() {
  let now = today;
  const calls = [];
  const opts = {
    projectRoot: 'test',
    symbols: ['BTCUSDT', 'ETHUSDT'],
    plan: 'free',
    maxRequests: 50,
    signal: new AbortController().signal,
  };
  const state = newState(today);
  const host = {
    now: () => now,
    save: async () => {},
    collect: async (q) => {
      calls.push(q);
      return { requests: 2, snapshot: { hash: 'pinned' } };
    },
    coverage: async () => ({ subjects: [{ gaps: [] }] }),
  };
  return {
    state,
    host,
    calls,
    opts,
    run: (at, previous = state) => {
      now = at;
      return collectDue(host, opts, previous);
    },
  };
}
test('uses UTC collection windows, skips duplicates across restarts and resets the daily budget', async () => {
  for (const [name, minutes] of [
    ['free', 0],
    ['lite', 720],
    ['pro', 360],
    ['ultra', 15],
    ['paid', 720],
  ]) {
    assert.equal(
      schedule(name, today + day - 1).start,
      today + minutes * 60000,
    );
  }
  const { opts, run, calls, state } = setup();
  opts.plan = 'paid';
  await run(today);
  assert.equal(calls.length, 0);
  assert.equal((await run(today + day / 2)).complete, 2);
  assert.equal(calls[0].to, today);
  assert.equal(calls[0].from, today - 29 * day);
  await run(today + day - 1, structuredClone(state));
  assert.equal(calls.length, 2);
  await run(today + 1.5 * day);
  assert.equal(calls.length, 4);
  assert.equal(state.charged, 4);
});
test('requests missing summaries again, leaves warming histories alone and stops after three attempts', async () => {
  const { host, run, calls } = setup();
  host.coverage = async (q) => ({
    subjects: [
      {
        gaps:
          q.subjects[0] === 'BTCUSDT'
            ? [{ from: q.to - day, to: q.to }]
            : [{ from: q.from, to: q.from + day }],
      },
    ],
  });
  const result = await run(today);
  assert.deepEqual(result.status.pending, [
    'assetfeed.bybitMentionsD2:BTCUSDT',
  ]);
  assert.deepEqual(result.status.warming, [
    'assetfeed.bybitMentionsD2:ETHUSDT',
  ]);
  assert.equal(calls[0].to, today - day);
  for (const min of [10, 30, 60, 90]) await run(today + min * 60000);
  assert.equal(calls.length, 4);
  assert.equal(calls.filter((q) => q.subjects[0] === 'ETHUSDT').length, 1);
});
test('persists quota limits across UTC rollover and respects the explicit request budget', async () => {
  const { host, opts, state, calls, run } = setup();
  const reset = today + day + 3600000;
  const collect = host.collect;
  host.collect = async () => {
    throw Error(
      'Provider HTTP error 429 credits_exhausted until ' +
        new Date(reset).toISOString(),
    );
  };
  assert.equal((await run(today)).pauseUntil, reset);
  host.collect = collect;
  await run(reset - 1);
  assert.equal(calls.length, 0);
  opts.maxRequests = 3;
  await run(reset);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxRequests, 3);
  assert.equal(state.charged, 2);
  await run(reset + 3600000);
  assert.equal(calls.length, 1);
});
test('caps the next job at the hourly remainder and releases the limit at reset', async () => {
  const { host, calls, opts, run } = setup();
  opts.symbols.push('SOLUSDT');
  const collect = host.collect;
  const reset = today + 3600000;
  host.collect = async (q) => ({
    ...(await collect(q)),
    limits: {
      'X-RateLimit-Reset': String(reset / 1000),
      'X-RateLimit-Remaining': calls.length === 1 ? '3' : '1',
    },
  });
  assert.equal((await run(today)).pauseUntil, reset);
  assert.deepEqual(
    calls.map((q) => q.maxRequests),
    [12, 3],
  );
  await run(reset);
  assert.equal(calls.at(-1).maxRequests, 12);
});
test('stops at quota headers, distinguishes ambiguous and missing symbols, stops on bad credentials', async () => {
  for (const limits of [
    { 'X-RateLimit-Remaining': '0' },
    { 'X-Quota-Remaining': '0' },
  ]) {
    const { host, run, calls } = setup();
    const collect = host.collect;
    host.collect = async (q) => ({ ...(await collect(q)), limits });
    assert.ok((await run(today)).pauseUntil > today);
    assert.equal(calls.length, 1);
  }
  const { host, run } = setup();
  host.collect = async (q) => {
    throw Error(
      q.subjects[0] === 'BTCUSDT'
        ? 'Missing or ambiguous ticker'
        : 'Unmapped asset',
    );
  };
  const result = await run(today);
  assert.equal(result.status.ambiguous.length, 1);
  assert.equal(result.status.unmapped.length, 1);
  host.collect = async () => {
    throw Error('Provider HTTP error 401');
  };
  await assert.rejects(run(today + day), /access denied/);
});

test('reserves the final retry for noon when an early paid summary is late', async () => {
  const { host, opts, calls, run } = setup();
  opts.symbols = ['ETHUSDT'];
  opts.plan = 'pro';
  host.coverage = async (q) => ({
    subjects: [{ gaps: [{ from: q.to - day, to: q.to }] }],
  });
  for (const hour of [6, 6.5, 7, 11]) await run(today + hour * 3600000);
  assert.equal(calls.length, 2);
  await run(today + day / 2);
  assert.equal(calls.length, 3);
});
