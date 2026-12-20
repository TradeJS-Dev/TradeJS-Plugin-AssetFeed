import type { DataSnapshot } from '@tradejs/types';
import type {
  collectProvider,
  providerCoverage,
} from '@tradejs/node/dataProviders';
import {
  day,
  integer,
  targetEnd,
  mentionsProjection,
  bybitSentiment,
  type Feed,
} from './protocol';
import { validSymbol } from './catalog';
import { settings } from './collect';

const minute = 60000;
const startMinutes = { free: 0, lite: 720, pro: 360, ultra: 15, paid: 720 };
export type Plan = keyof typeof startMinutes;
export function schedule(plan: Plan, now: number) {
  if (!Object.hasOwn(startMinutes, plan)) throw Error('Unknown AssetFeed plan');
  const today = targetEnd(integer(now, 0), 0);
  const feed = mentionsProjection(plan === 'free' ? 2 : 1, true);
  return {
    today,
    start: today + startMinutes[plan] * minute,
    feed,
    end: today - feed.offsetMs,
  };
}

type Status =
  | 'complete'
  | 'warming'
  | 'pending'
  | 'ambiguous'
  | 'unmapped'
  | 'invalid'
  | 'retry'
  | 'unauthorized'
  | 'limit'
  | 'budget';
type Job = { status: Status; attempts: number; next: number; gaps?: number };
export type CollectionState = {
  today: number;
  charged: number;
  pauseUntil: number;
  jobs: Record<string, Job>;
  limits?: Record<string, string>;
  snapshot?: DataSnapshot;
};
export function newState(today: number): CollectionState {
  return { today, charged: 0, pauseUntil: 0, jobs: {} };
}
type Host = {
  collect: (
    request: Parameters<typeof collectProvider>[0],
  ) => Promise<
    Pick<
      Awaited<ReturnType<typeof collectProvider>>,
      'requests' | 'limits' | 'snapshot'
    >
  >;
  coverage: (
    request: Parameters<typeof providerCoverage>[0],
  ) => Promise<{ subjects: { gaps: { from: number; to: number }[] }[] }>;
  save: (state: CollectionState) => Promise<void>;
  now: () => number;
};
type Options = {
  projectRoot: string;
  symbols: readonly string[];
  plan: Plan;
  maxRequests: number;
  sentiment?: boolean;
  signal: AbortSignal;
};

function pause(state: CollectionState, now: number) {
  const limits = state.limits;
  if (limits?.['X-Quota-Remaining'] === '0')
    state.pauseUntil = state.today + day;
  else if (Number(limits?.['X-RateLimit-Remaining']) < 2) {
    const reset = Number(limits?.['X-RateLimit-Reset']);
    const time = reset < 1e12 ? reset * 1000 : reset;
    state.pauseUntil = time > now ? time : now + 60 * minute;
  }
}

// A failed host call doesn't report its HTTP usage. Charge the reserved maximum.
function failure(error: unknown, state: CollectionState, now: number): Status {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('credits_exhausted')) {
    const reset = Date.parse(message.split(' until ')[1] ?? '');
    state.pauseUntil = reset > now ? reset : state.today + day;
    return 'limit';
  }
  if (/HTTP error 40[13]|Missing provider credential/.test(message)) {
    return 'unauthorized';
  }
  if (/HTTP error 429|quota exhausted/.test(message)) {
    state.pauseUntil = now + 60 * minute;
    return 'limit';
  }
  if (message === 'No completed days in range') return 'pending';
  if (message.includes('ambiguous')) return 'ambiguous';
  if (message === 'Unmapped asset') return 'unmapped';
  if (/request budget/.test(message)) return 'budget';
  if (
    /HTTP error 422|Wrong |Invalid |Incomplete directory|Expected |Search failed/.test(
      message,
    )
  )
    return 'invalid';
  return 'retry';
}

export async function collectDue(
  host: Host,
  options: Options,
  state: CollectionState,
) {
  const { projectRoot, plan, maxRequests, signal } = options;
  integer(maxRequests, 2);
  const { today, start, feed } = schedule(plan, host.now());
  if (state.today !== today) {
    const pauseUntil = state.pauseUntil;
    Object.assign(state, newState(today), {
      pauseUntil,
      limits: undefined,
      snapshot: undefined,
    });
  }
  const symbols = [...new Set(options.symbols)];
  if (!symbols.length || symbols.some((s) => !validSymbol(s)))
    throw Error('Expected USDT symbols');
  const datasets: Feed[] = options.sentiment ? [feed, bybitSentiment] : [feed];
  const jobs = datasets.flatMap((spec) =>
    symbols.map((symbol) => ({ spec, symbol, key: spec.id + ':' + symbol })),
  );
  for (const { spec, symbol, key } of jobs) {
    const now = host.now();
    signal.throwIfAborted();
    if (now < start || now < state.pauseUntil || now >= today + day) break;
    const prev = state.jobs[key];
    if (prev && (prev.attempts >= 3 || prev.next > now)) continue;
    if (state.pauseUntil) {
      // The pause has expired. The previous window's headers no longer apply.
      state.pauseUntil = 0;
      state.limits = undefined;
    }
    const remaining = Number(state.limits?.['X-RateLimit-Remaining']);
    const budget = Math.min(
      12,
      maxRequests - state.charged,
      Number.isSafeInteger(remaining) ? remaining : Infinity,
    );
    if (budget < 2) break;
    const to = today - spec.offsetMs;
    const params = settings({}, spec);
    const query = {
      projectRoot,
      dataset: spec.id,
      subjects: [symbol],
      from: to - ((params.baselineDays ?? 0) + 1) * day,
      to,
    };
    const job: Job = {
      status: 'retry',
      attempts: (prev?.attempts ?? 0) + 1,
      next: now + 30 * minute,
    };
    state.jobs[key] = job;
    state.charged += budget;
    await host.save(state);
    try {
      const result = await host.collect({
        ...query,
        params,
        operation: 'sync',
        maxRequests: budget,
        signal,
      });
      state.charged -= budget - integer(result.requests, 1, budget);
      state.limits = result.limits;
      state.snapshot = result.snapshot;
      pause(state, host.now());
      const { subjects } = await host.coverage({
        ...query,
        snapshot: result.snapshot,
      });
      const gaps = subjects[0]?.gaps;
      if (!gaps) throw Error('Missing coverage');
      job.gaps = gaps.reduce((sum, gap) => sum + (gap.to - gap.from) / day, 0);
      job.status = gaps.some((gap) => gap.to > to - day)
        ? 'pending'
        : gaps.length
          ? 'warming'
          : 'complete';
    } catch (error) {
      signal.throwIfAborted();
      job.status = failure(error, state, host.now());
    }
    if (!['pending', 'retry', 'limit'].includes(job.status))
      job.next = today + day;
    // Keep an attempt for the latest confirmed paid publication time.
    else if (plan !== 'free' && spec === feed && job.attempts === 2)
      job.next = Math.max(job.next, today + startMinutes.paid * minute);
    if (job.status === 'unauthorized') {
      delete state.jobs[key];
      await host.save(state);
      throw Error('AssetFeed access denied');
    }
    await host.save(state);
  }
  const status: Record<string, string[]> = {};
  for (const { key } of jobs) {
    const code = state.jobs[key]?.status ?? 'waiting';
    (status[code] ??= []).push(key);
  }
  return {
    today,
    start,
    symbols: symbols.length,
    requested: jobs.length,
    complete: status.complete?.length ?? 0,
    status,
    charged: state.charged,
    pauseUntil: state.pauseUntil,
    limits: state.limits,
    snapshot: state.snapshot,
  };
}
