import type { AiFeaturePrimitive } from '@tradejs/types';
// Minimal structural subset while published types predate data providers.
// test/host-contract.mts checks the built declarations against TradeJS.
export type Values = Readonly<Record<string, AiFeaturePrimitive>>;
export type Request = {
  from: number;
  to: number;
  subjects: readonly string[];
  operation: 'sync' | 'backfill';
  params: Values;
  maxRequests: number;
  signal: AbortSignal;
};
export interface IO {
  read(input: {
    resource: string;
    query: Readonly<Record<string, string>>;
  }): AsyncIterable<Uint8Array>;
}
export type Origin = {
  subject: string;
  provenance: 'observed' | 'reconstructed';
  availableAt?: number;
};
type Period = { kind: 'period'; start: number; end: number };
type Tick = { kind: 'tick'; eventAt: number; sequence: string };
export type Row = Origin &
  Period & {
    key: string;
    publishedAt: null;
    value: Values;
  };
export type Coverage = Origin & { from: number; to: number };
export type Page = {
  rows: Row[];
  rechecks?: Row[];
  coverage: Coverage[];
  cursor: null;
  complete: true;
};
export type Observation = (Period | Tick | { kind: 'event' }) & {
  subject: string;
  value: Values;
  availableAt: number;
  observedAt: number;
};
export type Reader = {
  subject: string;
  asOf: number;
  rows: readonly Observation[];
};
export type Projection = {
  values: Values;
  periodEnd?: number;
  missing?: Record<string, string>;
  status?: 'partial' | 'unavailable' | 'stale';
  diagnostics?: Values;
};

export const day = 86400000;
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
export const version = { schemaVersion: 1, projectionVersion: 1 } as const;
export const source = {
  ...version,
  kind: 'features',
  discrete: true,
  observeOnly: true,
  subject: { kind: 'global' },
} as const;
export const observe = (dataset: string, params: Values) => ({
  dataset,
  ...version,
  mode: 'observe' as const,
  params,
});
