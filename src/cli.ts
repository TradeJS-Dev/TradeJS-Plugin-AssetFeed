#!/usr/bin/env node
import { parseArgs } from 'node:util';
import {
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  bybitResources,
  bybitSymbols,
  listBybitSymbols,
  validSymbol,
} from './catalog';
import { dataProviderEntries } from './index';
import {
  collectDue,
  schedule,
  newState,
  type CollectionState,
  type Plan,
} from './scheduler';
import { day, integer, object } from './protocol';

const help = `tradejs-assetfeed check --plan free [--symbols BTCUSDT] [--maxRequests 12]
tradejs-assetfeed symbols [--instruments path.json]
tradejs-assetfeed sync|watch --plan free|lite|pro|ultra|paid --maxRequests N
  [--symbols BTCUSDT,ETHUSDT | --instruments path.json] [--sentiment]
sync/watch default to the full live Bybit USDT perpetual list. N is the shared daily AssetFeed request budget.`;
const controller = new AbortController();
const { signal } = controller;
const print = (value: unknown) => console.log(JSON.stringify(value));
class UserError extends Error {}

async function load(path: string, today: number): Promise<CollectionState> {
  const contents = await readFile(path, 'utf8').catch(
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );
  if (contents === null) return newState(today);
  const state = JSON.parse(contents);
  if (!state || state.version !== 1)
    throw new UserError('Unsupported collection state');
  const data = object(state.data);
  integer(data.today, 0, today);
  integer(data.charged, 0);
  integer(data.pauseUntil, 0);
  for (const entry of Object.values(object(data.jobs))) {
    const job = object(entry);
    integer(job.next, 0);
    integer(job.attempts, 1, 3);
  }
  return state.data;
}

async function check(plan: Plan, symbol: string, maxRequests: number) {
  const { createCollectorTransport } =
    await import('@tradejs/infra/dataProviders');
  const { feed, end } = schedule(plan, Date.now());
  const dataset = dataProviderEntries[0].datasets.find(
    (item) => item.id === feed.id,
  )!;
  const transport = createCollectorTransport(
    dataset.resources,
    maxRequests,
    signal,
  );
  const request = {
    subjects: [symbol],
    params: dataset.parseParams({}),
    maxRequests,
    operation: 'sync' as const,
    from: end - 29 * day,
    to: end,
    cursor: null,
    signal,
  };
  for await (const page of dataset.collect(request, transport.io)) {
    const target = page.rows.find((r) => r.kind === 'period' && r.end === end);
    print({
      symbol,
      dataset: feed.id,
      slug: page.rows[0]?.value.slug,
      periodEnd: end,
      received: page.rows.length,
      targetAvailable: !!target,
      ...transport.usage(),
    });
  }
}

async function main() {
  const str = { type: 'string' } as const;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      plan: str,
      symbols: str,
      instruments: str,
      maxRequests: str,
      sentiment: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const [command] = positionals;
  if (values.help || !command) return console.log(help);
  if (
    positionals.length !== 1 ||
    !['symbols', 'check', 'sync', 'watch'].includes(command) ||
    (values.symbols !== undefined && values.instruments !== undefined)
  )
    throw new UserError(help);
  const supplied = values.symbols?.split(',').map((s) => s.trim());
  if (supplied?.some((s) => !validSymbol(s)))
    throw new UserError('Expected USDT symbols');
  const universe = async () => {
    if (supplied) return [...new Set(supplied)];
    if (values.instruments !== undefined) {
      const contracts = JSON.parse(await readFile(values.instruments, 'utf8'));
      return bybitSymbols(contracts);
    }
    const { createCollectorTransport } =
      await import('@tradejs/infra/dataProviders');
    const tx = createCollectorTransport(bybitResources, 20, signal);
    return listBybitSymbols(tx.io);
  };
  if (command === 'symbols') return print(await universe());
  const plan = values.plan as Plan;
  if (!['free', 'lite', 'pro', 'ultra', 'paid'].includes(plan))
    throw new UserError(help);
  const maxRequests = Number(
    values.maxRequests ?? (command === 'check' ? 12 : NaN),
  );
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 2)
    throw new UserError(help);
  if (!process.env.TRADEJS_DATA_ASSETFEED_API_KEY?.trim())
    throw new UserError(
      'Missing TRADEJS_DATA_ASSETFEED_API_KEY in the collector environment',
    );
  if (command === 'check') {
    if (
      values.instruments !== undefined ||
      values.sentiment ||
      (supplied && supplied.length !== 1)
    )
      throw new UserError(help);
    return check(plan, supplied?.[0] ?? 'BTCUSDT', maxRequests);
  }

  // Match the standalone TradeJS collector's environment boundary before loading Project code.
  for (const key of Object.keys(process.env)) {
    if (
      !/^(?:PATH|HOME|PWD|TMPDIR|LANG|TZ|NODE_ENV|PROJECT_CWD|PGOPTIONS|PG_(?:HOST|USER|PASSWORD|PORT|DATABASE|DB|POOL_MAX|CONNECTION_TIMEOUT_MS)|TRADEJS_DATA_ASSETFEED_API_KEY)$/.test(
        key,
      )
    )
      delete process.env[key];
  }
  const projectRoot = process.cwd();
  process.env.PROJECT_CWD = projectRoot;
  const {
    collectProvider,
    providerCoverage,
    providerScope,
    loadDataProviders,
  } = await import('@tradejs/node/dataProviders');
  const catalog = await loadDataProviders(projectRoot);
  if (!catalog.has(schedule(plan, Date.now()).feed.id))
    throw new UserError('Register @tradejs/plugin-assetfeed in dataProviders');
  const { closeTimescalePool } =
    await import('@tradejs/infra/timescale/client');
  const scope = await providerScope(projectRoot);
  const dir = join(projectRoot, 'data', 'assetfeed');
  await mkdir(dir, { recursive: true });
  const path = join(dir, scope + '.json');
  const lock = path + '.lock';
  const file = await open(lock, 'wx', 0o600).catch(() => {
    throw new UserError('Check collector lock: ' + lock);
  });
  try {
    await file.writeFile(String(process.pid));
    const state = await load(path, schedule(plan, Date.now()).today);
    const save = async (data: CollectionState) => {
      await writeFile(path + '.tmp', JSON.stringify({ version: 1, data }), {
        mode: 0o600,
      });
      await rename(path + '.tmp', path);
    };
    let symbols: string[] | undefined;
    let lastDay = -1;
    do {
      const now = Date.now();
      const { today, start } = schedule(plan, now);
      const due = Math.max(start, state.pauseUntil);
      if (now < due) print({ waitingUntil: due });
      else {
        if (!symbols || lastDay !== today) {
          try {
            symbols = await universe();
          } catch (error) {
            if (
              command !== 'watch' ||
              supplied ||
              values.instruments !== undefined
            )
              throw error;
            console.error(
              'Bybit directory unavailable. Retrying in 15 minutes.',
            );
            await wait(15 * 60000, undefined, { signal });
            continue;
          }
        }
        lastDay = today;
        const result = await collectDue(
          {
            collect: collectProvider,
            coverage: providerCoverage,
            save,
            now: Date.now,
          },
          {
            symbols,
            plan,
            projectRoot,
            maxRequests,
            sentiment: values.sentiment,
            signal,
          },
          state,
        );
        print(result);
      }
      if (command !== 'watch') break;
      const next = Math.max(
        state.pauseUntil,
        now < start ? start : Math.min(today + day, Date.now() + 15 * 60000),
      );
      await wait(Math.max(1000, Math.min(day, next - Date.now())), undefined, {
        signal,
      });
    } while (!signal.aborted);
  } finally {
    await file.close();
    await unlink(lock);
    await closeTimescalePool();
  }
}
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
main().catch((error: unknown) => {
  if (signal.aborted) return;
  // Do not echo external payloads, configured credentials or database errors.
  const reason = error instanceof Error ? error.message : '';
  console.error(
    error instanceof UserError ||
      /^(Provider HTTP error \d{1,3}( [a-z_]+( until [0-9T:Z.-]+)?)?|AssetFeed access denied|Missing or ambiguous ticker|Unmapped asset|No completed days in range|Incomplete directory or request budget)$/.test(
        reason,
      )
      ? reason
      : 'AssetFeed command failed. Check options, project registration, database and provider access.',
  );
  process.exitCode = 1;
});
