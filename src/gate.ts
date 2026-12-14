import { day, integer, type Values } from './protocol';
export type SpikePolicy = {
  version: number;
  minMentions: number;
  spikeMultiplier: number;
};
type Slice = {
  asOf: number;
  periodEnd?: number;
  status: string;
  values: Values;
  revisionHash: string;
};
type Intent = 'new' | 'increase' | 'exit' | 'protect' | 'skip';
export function beforeEntryGate(
  slice: Slice | undefined,
  intent: Intent,
  policy: SpikePolicy,
  snapshotId = slice?.revisionHash,
) {
  integer(policy.version, 1);
  integer(policy.minMentions, 0);
  if (!Number.isFinite(policy.spikeMultiplier) || policy.spikeMultiplier <= 0)
    throw Error('Invalid multiplier');
  if (
    intent !== 'new' ||
    slice?.status !== 'available' ||
    !slice.periodEnd ||
    slice.periodEnd !== Math.floor(slice.asOf / day) * day ||
    !snapshotId
  )
    return { allow: true } as const;
  const { mentions1d, mentionsBaseline, mentionsMultiple } = slice.values;
  if (
    typeof mentions1d !== 'number' ||
    typeof mentionsBaseline !== 'number' ||
    mentionsBaseline <= 0 ||
    typeof mentionsMultiple !== 'number' ||
    !Number.isFinite(mentionsMultiple) ||
    mentionsMultiple !== mentions1d / mentionsBaseline
  )
    return { allow: true } as const;
  const audit = {
    date: new Date(slice.periodEnd - day).toISOString().slice(0, 10),
    mentions1d,
    mentionsBaseline,
    mentionsMultiple,
    ...policy,
    snapshotId,
    revisionHash: slice.revisionHash,
  };
  return mentions1d >= policy.minMentions &&
    mentionsMultiple >= policy.spikeMultiplier
    ? ({ allow: false, reason: 'ASSETFEED_MENTION_SPIKE', audit } as const)
    : ({ allow: true, audit } as const);
}
type GateContext = {
  providers?: Readonly<Record<string, Slice>>;
  decision: {
    orderPlan: { positionIntent?: 'open' | 'increase' };
    signal?: { dataDecision?: { snapshot: { hash: string } | null } } | null;
  };
};
type Audit = NonNullable<ReturnType<typeof beforeEntryGate>['audit']>;
// Opt-in strategy adapter. Deferred entry confirmations receive a new frame.
export function createEntryGate(
  policy: SpikePolicy,
  save: (audit: Audit) => void | Promise<void>,
) {
  const thresholds = Object.freeze({ ...policy });
  return async ({ providers, decision }: GateContext) => {
    const intent =
      decision.orderPlan.positionIntent === 'increase' ? 'increase' : 'new';
    const result = beforeEntryGate(
      providers?.['assetfeed.mentions'],
      intent,
      thresholds,
      decision.signal?.dataDecision?.snapshot?.hash,
    );
    if (!result.allow) await save(result.audit);
    return result;
  };
}
// Daily prevalence uses the first eligible decision per symbol and day.
// Count every new entry separately, using the revision visible at its own time.
export function reportSpikes(
  decisions: readonly {
    symbol: string;
    intent: Intent;
    inputs: Readonly<Record<string, Slice>>;
    snapshot: { hash: string } | null;
  }[],
  policy: SpikePolicy,
) {
  const days = new Map<string, boolean>();
  let entries = 0,
    wouldReject = 0,
    missing = 0;
  for (const d of [...decisions].sort(
    (a, b) =>
      (a.inputs['assetfeed.mentions']?.asOf ?? 0) -
      (b.inputs['assetfeed.mentions']?.asOf ?? 0),
  )) {
    const result = beforeEntryGate(
      d.inputs['assetfeed.mentions'],
      'new',
      policy,
      d.snapshot?.hash,
    );
    if (!result.audit) {
      missing++;
      continue;
    }
    const key = d.symbol + ':' + result.audit.date;
    if (!days.has(key)) days.set(key, !result.allow);
    if (d.intent === 'new') {
      entries++;
      if (!result.allow) wouldReject++;
    }
  }
  const spikes = [...days.values()].filter(Boolean).length;
  return {
    days: days.size,
    spikes,
    share: days.size ? spikes / days.size : null,
    entries,
    wouldReject,
    missing,
  };
}
