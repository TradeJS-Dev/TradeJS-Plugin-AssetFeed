import { integer, list, object, read, type IO } from './protocol';

export const bybitResources = {
  instruments: { url: 'https://api.bybit.com/v5/market/instruments-info' },
} as const;

export function bybitSymbols(instruments: unknown) {
  const symbols = new Set<string>();
  for (const raw of list(instruments)) {
    const item = object(raw);
    if (
      item.status !== 'Trading' ||
      item.contractType !== 'LinearPerpetual' ||
      item.quoteCoin !== 'USDT' ||
      item.settleCoin !== 'USDT' ||
      item.marketRegion ||
      item.underlyingTicker ||
      item.isPreListing ||
      typeof item.symbol !== 'string' ||
      typeof item.baseCoin !== 'string' ||
      item.symbol !== item.baseCoin + 'USDT' ||
      !validSymbol(item.symbol)
    )
      continue;
    symbols.add(item.symbol);
  }
  return [...symbols].sort();
}
export const validSymbol = (symbol: string) =>
  /^[\p{L}\p{N}]{1,60}USDT$/u.test(symbol) && symbol === symbol.toUpperCase();

function nextCursor(value: unknown, seen: Set<string>) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !value.trim() || seen.has(value))
    throw Error('Invalid or repeated cursor');
  seen.add(value);
  return value;
}

export async function listBybitSymbols(io: IO) {
  const seen = new Set<string>();
  const symbols = new Set<string>();
  let cursor = '';
  do {
    const reply = object(
      await read(io, 'instruments', {
        category: 'linear',
        status: 'Trading',
        limit: '1000',
        ...(cursor ? { cursor } : {}),
      }),
    );
    if (reply.retCode !== 0) throw Error('Bybit directory unavailable');
    const page = object(reply.result);
    for (const symbol of bybitSymbols(page.list)) symbols.add(symbol);
    cursor = nextCursor(page.nextPageCursor, seen);
  } while (cursor);
  if (!symbols.size) throw Error('No trading USDT perpetuals');
  return [...symbols].sort();
}

type Asset = { slug: string; id: number; ticker: string };
export function bybitTicker(symbol: string) {
  if (!validSymbol(symbol)) throw Error('Invalid USDT symbol');
  // Bybit quotes bundles of low-priced coins. Keep names like 1INCH intact.
  return symbol
    .slice(0, -4)
    .replace(/^(?:1000000000|1000000|10000|1000)(?=[A-Z])/u, '');
}

// A partial search cannot establish a unique mapping. Reserve a request for the series.
export async function resolveAsset(
  io: IO,
  ticker: string,
  maxRequests: number,
  pinnedSlug?: string,
): Promise<Asset> {
  const seen = new Set<string>();
  let cursor = '',
    pages = 0;
  let match: Asset | undefined;
  do {
    if (++pages >= maxRequests)
      throw Error('Incomplete directory or request budget');
    const answer = object(
      await read(io, 'search', {
        query: pinnedSlug ?? ticker,
        ...(cursor ? { cursor } : {}),
      }),
    );
    if (answer.success !== true) throw Error('Search failed');
    for (const raw of list(answer.data)) {
      const coin = object(raw);
      if (pinnedSlug && coin.slug !== pinnedSlug) continue;
      if (
        typeof coin.symbol !== 'string' ||
        coin.symbol.toUpperCase() !== ticker
      ) {
        if (pinnedSlug) throw Error('Ticker mismatch');
        continue;
      }
      if (typeof coin.slug !== 'string' || !coin.slug.trim())
        throw Error('Invalid slug');
      if (match) throw Error('Missing or ambiguous ticker');
      match = { ticker, slug: coin.slug, id: integer(coin.id, 1) };
    }
    const meta = answer.meta == null ? {} : object(answer.meta);
    cursor = nextCursor(meta.next_cursor, seen);
    if (meta.has_more !== Boolean(cursor))
      throw Error('Incomplete directory pagination');
  } while (cursor);
  if (!match) throw Error('Unmapped asset');
  return match;
}
