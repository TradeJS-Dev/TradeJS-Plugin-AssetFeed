import {
  day,
  field,
  source,
  observe,
  type Reader,
  type Request,
  type IO,
  type Values,
  type Projection,
} from './protocol';
import { mappings, resource, collect, settings } from './collect';
export { planCollection } from './collect';
export {
  beforeEntryGate,
  createEntryGate,
  reportSpikes,
  type SpikePolicy,
} from './gate';

function project(reader: Reader, p: Values, mentions: boolean): Projection {
  const { asOf, subject } = reader;
  const periodEnd = Math.floor(asOf / day) * day;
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
    const v = row.value.amount;
    if (v === null || (typeof v === 'number' && Number.isFinite(v)))
      points.set(row.end, v);
  }
  if (!points.has(periodEnd))
    return { values: {}, status: points.size ? 'stale' : 'unavailable' };
  const value = points.get(periodEnd) ?? null;
  if (!mentions)
    return {
      periodEnd,
      values: { sentimentIndex: value },
      ...(value === null
        ? { missing: { sentimentIndex: 'insufficient_posts' } }
        : {}),
    };
  const n = settings(p, true).baselineDays!;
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
  return { periodEnd, values };
}
const target = (unit: string, description: string) =>
  field('target', unit, description);
function dataset(
  mentions: boolean,
  fields: Record<string, ReturnType<typeof target>>,
) {
  return {
    ...source,
    id: mentions ? 'assetfeed.mentions' : 'assetfeed.sentiment',
    observeOnly: !mentions,
    subject: { kind: 'mapped' as const, mappings },
    lookbackMs: (mentions ? 365 : 3) * day,
    maxAgeMs: day,
    fields,
    resources: {
      search: resource('search_cryptos'),
      series: resource(mentions ? 'get_chart_data' : 'get_market_index'),
    },
    parseParams: (raw: unknown) => settings(raw, mentions),
    collect: (q: Request, io: IO) => collect(q, io, mentions),
    project: (r: Reader, p: Values) => project(r, p, mentions),
  };
}
const datasets = [
  dataset(true, {
    mentions1d: target('count', 'Mentions during the previous UTC day'),
    mentionsBaseline: target(
      'count',
      'Mean mentions over the preceding full days',
    ),
    mentionsMultiple: target(
      'ratio',
      'Mentions relative to their previous mean',
    ),
  }),
  dataset(false, {
    sentimentIndex: target('index', 'Asset sentiment on a 0 to 100 scale'),
  }),
];
export const dataProviderEntries = [
  { id: 'assetfeed', apiVersion: 1, datasets },
] as const;
export const observeInputs = datasets.map((d) =>
  observe(d.id, d.parseParams({})),
);
