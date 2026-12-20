import { bybitTicker, resolveAsset } from './catalog';
import {
  day,
  isBybit,
  isMentions,
  type Feed,
  mentionsProjection,
  sentiment,
  origin,
  delayOf,
  integer,
  object,
  list,
  read,
  params,
  type MentionsVersion,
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
export function planCollection(
  symbols: readonly string[],
  asOf: number,
  projectionVersion: MentionsVersion = 1,
) {
  integer(asOf, 0);
  const mentions = mentionsProjection(projectionVersion);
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
    for (const dataset of [mentions.id, sentiment.id])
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
export function settings(raw: unknown, spec: Feed) {
  const mentions = isMentions(spec);
  const p = params(raw, [
    'days',
    'reconstructionDelayMs',
    ...(mentions ? ['baselineDays'] : []),
  ]);
  const days = p.days === undefined ? (isBybit(spec) ? 'auto' : 30) : p.days;
  const depths = mentions ? [3, 7, 14, 30, 90, 180, 365] : [3, 7, 14, 30, 90];
  if (days !== 'auto' && (typeof days !== 'number' || !depths.includes(days)))
    throw Error('Unsupported depth');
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
export async function* collect(
  q: Request,
  io: IO,
  spec: Feed,
): AsyncGenerator<Page> {
  const mentions = isMentions(spec),
    dynamic = isBybit(spec);
  const p = settings(q.params, spec);
  const now = Date.now(),
    closed = Math.floor(now / day) * day;
  const [subject] = q.subjects;
  if (!subject || q.subjects.length !== 1) throw Error('Expected one subject');
  const pin = mappings.find(
    (m) => m.subject === subject && m.availableAt <= now,
  );
  const ticker = dynamic ? bybitTicker(subject) : pin?.ticker;
  if (!ticker) throw Error('Unmapped asset');
  origin(q, subject, closed, p.reconstructionDelayMs);
  const identity = await resolveAsset(
    io,
    ticker,
    q.maxRequests,
    dynamic ? undefined : pin?.subject,
  );
  const answer = object(
    await read(io, 'series', {
      class: 'crypto',
      identifier: identity.slug,
      ...(p.days === 'auto' ? {} : { days: String(p.days) }),
      ...(mentions ? { kind: 'mentions' } : {}),
    }),
  );
  if (answer.success !== true) throw Error('Unavailable series');
  const data = object(answer.data);
  if (mentions || data.asset != null) {
    const asset = object(data.asset);
    if (asset.class !== 'crypto' || asset.identifier !== identity.slug)
      throw Error('Wrong asset');
  }
  if (
    !mentions &&
    (typeof data.scope !== 'string' ||
      !data.scope ||
      data.scope === 'market' ||
      (data.identifier !== undefined && data.identifier !== identity.slug) ||
      (data.entity_id != null && data.entity_id !== identity.id) ||
      (!data.asset &&
        data.identifier !== identity.slug &&
        data.entity_id !== identity.id))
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
      value: {
        amount: n === null ? null : Number(n),
        ...(dynamic ? { slug: identity.slug, assetId: identity.id } : {}),
      },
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
