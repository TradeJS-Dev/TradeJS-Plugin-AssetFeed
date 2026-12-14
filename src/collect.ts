import {
  day,
  origin,
  delayOf,
  integer,
  object,
  list,
  read,
  params,
  type Request,
  type IO,
  type Page,
  type Row,
} from './protocol';
export const mappings = [
  {
    symbol: 'BTCUSDT',
    ticker: 'BTC',
    subject: 'bitcoin',
    from: 0,
    to: Number.MAX_SAFE_INTEGER,
    availableAt: Date.UTC(2026, 11, 14),
  },
];
export function planCollection(symbols: readonly string[], asOf: number) {
  integer(asOf, 0);
  const jobs: { dataset: string; subjects: string[] }[] = [],
    unmapped: string[] = [];
  for (const symbol of new Set(symbols)) {
    const match = mappings.filter(
      (m) =>
        m.symbol === symbol &&
        m.availableAt <= asOf &&
        m.from <= asOf &&
        asOf < m.to,
    );
    if (match.length !== 1) {
      unmapped.push(symbol);
      continue;
    }
    for (const dataset of ['assetfeed.mentions', 'assetfeed.sentiment'])
      jobs.push({ dataset, subjects: [match[0]!.subject] });
  }
  return { jobs, unmapped };
}
export const resource = (path: string) => ({
  url: 'https://api.assetfeed.com/api/v2/' + path,
  auth: {
    header: 'Authorization',
    prefix: 'Bearer ',
    env: 'TRADEJS_DATA_ASSETFEED_API_KEY',
  },
});
export function settings(raw: unknown, mentions: boolean) {
  const p = params(raw, [
    'days',
    'reconstructionDelayMs',
    ...(mentions ? ['baselineDays'] : []),
  ]);
  const days = p.days === undefined ? 30 : integer(p.days, 7);
  if (![7, 30, 90, 365].includes(days)) throw Error('Unsupported depth');
  return {
    days,
    reconstructionDelayMs: delayOf(p.reconstructionDelayMs),
    ...(mentions
      ? {
          baselineDays:
            p.baselineDays === undefined ? 28 : integer(p.baselineDays, 1, 363),
        }
      : {}),
  };
}
function date(x: unknown) {
  if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x))
    throw Error('Invalid date');
  const ms = Date.parse(x + 'T00:00:00Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== x)
    throw Error('Invalid date');
  return ms;
}
async function verify(io: IO, slug: string, ticker: string, max: number) {
  let matches = 0,
    cursor = '',
    pages = 0;
  const seen = new Set<string>();
  do {
    if (seen.has(cursor) || ++pages >= max)
      throw Error('Incomplete directory or request budget');
    seen.add(cursor);
    const answer = object(
      await read(io, 'search', { query: slug, ...(cursor ? { cursor } : {}) }),
    );
    if (answer.success === false) throw Error('Search failed');
    for (const item of list(object(answer.data ?? answer).results)) {
      const coin = object(item);
      if (coin.slug === slug) {
        if (coin.symbol !== ticker) throw Error('Ticker mismatch');
        matches++;
      }
    }
    const next = answer.meta == null ? null : object(answer.meta).next_cursor;
    if (next != null && (typeof next !== 'string' || !next))
      throw Error('Invalid cursor');
    cursor = next ?? '';
  } while (cursor);
  if (matches !== 1) throw Error('Missing or ambiguous slug');
}

export async function* collect(
  q: Request,
  io: IO,
  mentions: boolean,
): AsyncGenerator<Page> {
  const p = settings(q.params, mentions);
  const now = Date.now(),
    closed = Math.floor(now / day) * day;
  const match = mappings.find(
    (m) => m.subject === q.subjects[0] && m.availableAt <= now,
  );
  if (!match || q.subjects.length !== 1) throw Error('Unmapped asset');
  const subject = match.subject;
  origin(q, subject, closed, p.reconstructionDelayMs);
  await verify(io, subject, match.ticker, q.maxRequests);
  const answer = object(
    await read(io, 'series', {
      class: 'crypto',
      identifier: subject,
      days: String(p.days),
      ...(mentions ? { kind: 'mentions' } : {}),
    }),
  );
  if (answer.success !== true) throw Error('Unavailable series');
  const data = object(answer.data);
  if (mentions || data.asset != null) {
    const asset = object(data.asset);
    if (asset.class !== 'crypto' || asset.identifier !== subject)
      throw Error('Wrong asset');
  }
  if (
    !mentions &&
    (data.scope === 'market' ||
      data.scope == null ||
      (data.identifier !== undefined && data.identifier !== subject))
  )
    throw Error('Wrong sentiment scope');
  if (mentions && data.kind !== undefined && data.kind !== 'mentions')
    throw Error('Wrong series');
  const asOf = mentions ? closed : date(data.as_of);
  if (asOf > closed) throw Error('Future as_of');
  const seen = new Set<number>();
  const page: Page = {
    rows: [],
    coverage: [],
    ...(q.operation === 'sync' ? { rechecks: [] } : {}),
    cursor: null,
    complete: true,
  };
  for (const item of list(data.series)) {
    const entry = object(item),
      start = date(mentions ? entry.date : entry.day),
      end = start + day;
    if (start > asOf || seen.has(start))
      throw Error('Duplicate or inconsistent date');
    seen.add(start);
    if (end > closed) continue;
    const n = entry.value;
    if (mentions) integer(n, 0);
    else if (
      n !== null &&
      (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100)
    )
      throw Error('Invalid sentiment');
    const meta = origin(q, subject, end, p.reconstructionDelayMs);
    const row: Row = {
      ...meta,
      kind: 'period',
      key: subject + ':' + start,
      start,
      end,
      publishedAt: null,
      value: { amount: n === null ? null : Number(n) },
    };
    if (start >= q.from && end <= q.to) {
      page.rows.push(row);
      page.coverage.push({ ...meta, from: start, to: end });
    } else if (q.operation === 'sync') page.rechecks!.push(row);
  }
  if (!mentions && seen.size && !seen.has(asOf))
    throw Error('Missing as_of date');
  if (!page.coverage.length) throw Error('No completed days in range');
  yield page;
}
