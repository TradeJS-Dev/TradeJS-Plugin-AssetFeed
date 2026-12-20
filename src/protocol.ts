import type {
  DataRequest as Request,
  CollectorIO as IO,
  DataRecord,
  DataCoverageInterval,
  DataParams as Values,
} from '@tradejs/types';
export type { Request, IO, Values };
export type {
  DataReader as Reader,
  DataProjection as Projection,
} from '@tradejs/types';
export type Origin = Pick<DataRecord, 'subject' | 'provenance' | 'availableAt'>;
export type Row = DataRecord;
export type Page = {
  rows: Row[];
  rechecks?: Row[];
  coverage: DataCoverageInterval[];
  cursor: null;
  complete: true;
};

export const day = 86400000;
export const yesterday = {
  id: 'assetfeed.mentions',
  schemaVersion: 1,
  projectionVersion: 1,
  offsetMs: 0,
} as const;
export const twoDaysAgo = {
  id: 'assetfeed.mentionsD2',
  schemaVersion: 1,
  projectionVersion: 2,
  offsetMs: day,
} as const;
export const sentiment = {
  id: 'assetfeed.sentiment',
  schemaVersion: 1,
  projectionVersion: 1,
  offsetMs: 0,
} as const;
export const bybitYesterday = {
  ...yesterday,
  id: 'assetfeed.bybitMentions',
  schemaVersion: 2,
} as const;
export const bybitTwoDaysAgo = {
  ...twoDaysAgo,
  id: 'assetfeed.bybitMentionsD2',
  schemaVersion: 2,
} as const;
export const bybitSentiment = {
  ...sentiment,
  id: 'assetfeed.bybitSentiment',
  schemaVersion: 2,
} as const;
export const mentionFeeds = [
  yesterday,
  twoDaysAgo,
  bybitYesterday,
  bybitTwoDaysAgo,
] as const;
export type Feed =
  (typeof mentionFeeds)[number] | typeof sentiment | typeof bybitSentiment;
export const isBybit = (spec: Feed) => spec.schemaVersion === 2;
export const isMentions = (spec: Feed) =>
  spec.id !== sentiment.id && spec.id !== bybitSentiment.id;
export type MentionsVersion = 1 | 2;
export function mentionsProjection(
  projectionVersion: MentionsVersion = 1,
  bybit = false,
) {
  if (projectionVersion === yesterday.projectionVersion)
    return bybit ? bybitYesterday : yesterday;
  if (projectionVersion === twoDaysAgo.projectionVersion)
    return bybit ? bybitTwoDaysAgo : twoDaysAgo;
  throw Error('Unsupported mentions projection');
}
export function targetEnd(asOf: number, offsetMs: number) {
  return Math.floor(asOf / day) * day - offsetMs;
}
export function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x))
    throw Error('Expected object');
  return x as Record<string, unknown>;
}
export function list(x: unknown): unknown[] {
  if (!Array.isArray(x)) throw Error('Expected array');
  return x;
}
export function integer(
  x: unknown,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
) {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < min || x > max)
    throw Error('Invalid integer');
  return x;
}
export function params(raw: unknown, keys: string[]) {
  const p = object(raw);
  if (Object.keys(p).some((k) => !keys.includes(k)))
    throw Error('Unknown parameters');
  return p;
}
export async function read(
  io: IO,
  resource: string,
  query: Record<string, string>,
): Promise<unknown> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  for await (const chunk of io.read({ resource, query }))
    body += decoder.decode(chunk, { stream: true });
  return JSON.parse(body + decoder.decode());
}
export function origin(
  q: Request,
  subject: string,
  end: number,
  delay: number | null,
): Origin {
  if (q.operation === 'sync') return { subject, provenance: 'observed' };
  if (delay === null)
    throw Error('Explicit reconstructionDelayMs required for backfill');
  return {
    subject,
    provenance: 'reconstructed',
    availableAt: integer(end + delay, end),
  };
}
export function delayOf(x: unknown) {
  return x == null ? null : integer(x, 1, 365 * day);
}
export function field(
  scope: 'global' | 'target' | 'benchmark',
  unit: string,
  description: string,
) {
  return { scope, unit, description, ai: false };
}
export const source = {
  kind: 'features',
  discrete: true,
  observeOnly: true,
  subject: { kind: 'global' },
} as const;
export const observe = <V extends number, S extends number>(
  spec: { id: string; projectionVersion: V; schemaVersion: S },
  params: Values,
) => ({
  dataset: spec.id,
  schemaVersion: spec.schemaVersion,
  projectionVersion: spec.projectionVersion,
  mode: 'observe' as const,
  params,
});
