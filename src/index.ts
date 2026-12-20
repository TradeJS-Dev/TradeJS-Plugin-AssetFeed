import {
  day,
  field,
  source,
  observe,
  mentionsProjection,
  yesterday,
  twoDaysAgo,
  sentiment,
  bybitYesterday,
  bybitTwoDaysAgo,
  bybitSentiment,
  isMentions,
  isBybit,
  type Feed,
  targetEnd,
  type MentionsVersion,
  type Reader,
  type Request,
  type IO,
  type Values,
  type Projection,
} from './protocol';
import { mappings, resource, collect, settings } from './collect';
export { planCollection } from './collect';
export {
  collectDue,
  schedule,
  newState,
  type CollectionState,
  type Plan,
} from './scheduler';
export { bybitResources, bybitSymbols, listBybitSymbols } from './catalog';
export {
  beforeEntryGate,
  createMentionFilter,
  diagnoseSpikes,
  type SpikeDecision,
  createEntryGate,
  reportSpikes,
  type SpikePolicy,
} from './gate';

function project(reader: Reader, p: Values, spec: Feed): Projection {
  const { asOf, subject } = reader;
  const periodEnd = targetEnd(asOf, spec.offsetMs);
  const n = settings(p, spec).baselineDays ?? 0;
  let identity: { slug: string; assetId: number } | undefined;
  const points = new Map<number, number | null>();
  for (const row of reader.rows) {
    if (
      row.kind !== 'period' ||
      row.subject !== subject ||
      row.availableAt > asOf ||
      row.end > periodEnd ||
      row.end - row.start !== day ||
      row.end % day
    )
      continue;
    if (isBybit(spec) && row.end >= periodEnd - n * day) {
      const { slug, assetId } = row.value;
      if (
        typeof slug !== 'string' ||
        typeof assetId !== 'number' ||
        (identity && (identity.slug !== slug || identity.assetId !== assetId))
      )
        return { status: 'unavailable', values: {} };
      identity = { slug, assetId };
    }
    const v = row.value.amount;
    if (v === null || (typeof v === 'number' && Number.isFinite(v)))
      points.set(row.end, v);
  }
  if (!points.has(periodEnd))
    return { values: {}, status: points.size ? 'stale' : 'unavailable' };
  const value = points.get(periodEnd) ?? null;
  if (!isMentions(spec))
    return {
      periodEnd,
      values: { sentimentIndex: value },
      ...(value === null
        ? { missing: { sentimentIndex: 'insufficient_posts' } }
        : {}),
    };
  let sum = 0,
    complete = true;
  for (let i = 1; i <= n; i++) {
    const v = points.get(periodEnd - day * i);
    if (v == null) {
      complete = false;
      break;
    }
    sum += v;
  }
  const baseline = complete && Number.isSafeInteger(sum) ? sum / n : null;
  const values = {
    mentions1d: value,
    mentionsBaseline: baseline,
    mentionsMultiple: baseline && value !== null ? value / baseline : null,
  };
  if (baseline === null)
    return {
      periodEnd,
      values,
      missing: {
        mentionsBaseline: 'incomplete_baseline',
        mentionsMultiple: 'incomplete_baseline',
      },
    };
  if (baseline === 0)
    return {
      periodEnd,
      values,
      missing: { mentionsMultiple: 'zero_baseline' },
    };
  return { periodEnd, values, ...(identity ? { diagnostics: identity } : {}) };
}
const target = (unit: string, description: string) =>
  field('target', unit, description);
function dataset(spec: Feed) {
  const { id, projectionVersion, schemaVersion, offsetMs } = spec;
  const mentions = isMentions(spec);
  const fields: Record<string, ReturnType<typeof target>> = mentions
    ? {
        mentions1d: target(
          'count',
          !offsetMs
            ? 'Mentions during the previous UTC day'
            : 'Mentions two UTC days ago',
        ),
        mentionsBaseline: target(
          'count',
          'Mean mentions over the preceding full days',
        ),
        mentionsMultiple: target(
          'ratio',
          'Mentions relative to their previous mean',
        ),
      }
    : {
        sentimentIndex: target('index', 'Asset sentiment on a 0 to 100 scale'),
      };
  return {
    ...source,
    id,
    schemaVersion,
    projectionVersion,
    observeOnly: !mentions,
    subject: isBybit(spec)
      ? { kind: 'symbol' as const }
      : { kind: 'mapped' as const, mappings },
    lookbackMs: (mentions ? 365 : 3) * day,
    maxAgeMs: day + offsetMs,
    fields,
    resources: {
      search: resource('search_cryptos'),
      series: resource(mentions ? 'get_chart_data' : 'get_market_index'),
    },
    parseParams: (raw: unknown) => settings(raw, spec),
    collect: (q: Request, io: IO) => collect(q, io, spec),
    project: (r: Reader, p: Values) => project(r, p, spec),
  };
}
const datasets = [
  yesterday,
  sentiment,
  twoDaysAgo,
  bybitYesterday,
  bybitTwoDaysAgo,
  bybitSentiment,
].map(dataset);
export const dataProviderEntries = [
  { id: 'assetfeed', apiVersion: 1, datasets },
] as const;
export function mentionsInput(projectionVersion: MentionsVersion = 1) {
  const spec = mentionsProjection(projectionVersion);
  return observe(spec, settings({}, spec));
}
export function bybitMentionsInput(projectionVersion: MentionsVersion) {
  const spec = mentionsProjection(projectionVersion, true);
  return observe(spec, settings({}, spec));
}
export const bybitSentimentInput = observe(
  bybitSentiment,
  settings({}, bybitSentiment),
);
export const observeInputs = [yesterday, sentiment].map((spec) =>
  observe(spec, settings({}, spec)),
);
