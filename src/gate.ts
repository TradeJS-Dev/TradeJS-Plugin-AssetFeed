import { settings } from './collect';
import {
  day,
  integer,
  mentionsProjection,
  mentionFeeds,
  targetEnd,
  type MentionsVersion,
  type Values,
} from './protocol';
export type SpikePolicy = {
  version: number;
  projectionVersion?: MentionsVersion;
  dataset?: string;
  minMentions: number;
  spikeMultiplier: number;
};
type Slice = {
  asOf: number;
  periodEnd?: number;
  status: string;
  values: Values;
  revisionHash: string;
  missing?: Readonly<Record<string, string>>;
};
type Intent = 'new' | 'increase' | 'exit' | 'protect' | 'skip';
function validatePolicy(policy: SpikePolicy) {
  const bound = mentionFeeds.find((feed) => feed.id === policy.dataset);
  const projection = mentionsProjection(
    policy.projectionVersion ?? bound?.projectionVersion,
  );
  if (
    policy.dataset !== undefined &&
    bound?.projectionVersion !== projection.projectionVersion
  )
    throw Error('AssetFeed dataset/version mismatch');
  integer(policy.version, 1);
  integer(policy.minMentions, 0);
  if (!Number.isFinite(policy.spikeMultiplier) || policy.spikeMultiplier <= 0)
    throw Error('Invalid multiplier');
  return projection;
}

function selectFeed(
  inputs: Readonly<Record<string, Slice>>,
  policy: SpikePolicy,
) {
  const feeds = mentionFeeds.filter((feed) => Object.hasOwn(inputs, feed.id));
  const matches = feeds.filter(
    (feed) =>
      (!policy.dataset || policy.dataset === feed.id) &&
      (policy.projectionVersion === undefined ||
        policy.projectionVersion === feed.projectionVersion),
  );
  if (feeds.length && matches.length !== 1)
    throw Error(
      'AssetFeed dataset/version mismatch. Bind one input or specify its dataset and projectionVersion.',
    );
  return matches[0];
}
export function beforeEntryGate(
  slice: Slice | undefined,
  intent: Intent,
  policy: SpikePolicy,
  snapshotId = slice?.revisionHash,
) {
  const projection = validatePolicy(policy);
  if (
    intent !== 'new' ||
    slice?.status !== 'available' ||
    !slice.periodEnd ||
    !snapshotId
  )
    return { allow: true } as const;
  if (slice.periodEnd !== targetEnd(slice.asOf, projection.offsetMs))
    throw Error('AssetFeed period/version mismatch');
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
    projectionVersion: projection.projectionVersion,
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
export function createMentionFilter(
  input: {
    dataset: string;
    schemaVersion: number;
    projectionVersion: number;
    params: Values;
  },
  thresholds: Omit<SpikePolicy, 'projectionVersion' | 'dataset'>,
  save: (audit: Audit) => void | Promise<void>,
) {
  const spec = mentionFeeds.find((entry) => entry.id === input.dataset);
  if (
    !spec ||
    spec.schemaVersion !== input.schemaVersion ||
    spec.projectionVersion !== input.projectionVersion ||
    ('projectionVersion' in thresholds &&
      thresholds.projectionVersion !== spec.projectionVersion) ||
    ('dataset' in thresholds && thresholds.dataset !== spec.id)
  )
    throw Error('AssetFeed dataset/version mismatch');
  const binding = {
    dataset: spec.id,
    schemaVersion: spec.schemaVersion,
    projectionVersion: spec.projectionVersion,
  };
  const policy = Object.freeze({
    ...thresholds,
    dataset: spec.id,
    projectionVersion: spec.projectionVersion,
  });
  return {
    dataInputs: [
      {
        ...binding,
        params: settings(input.params, spec),
        mode: 'optional' as const,
      },
    ],
    contextRequirements: {
      dataProviders: [
        {
          ...binding,
          fields: ['mentions1d', 'mentionsBaseline', 'mentionsMultiple'],
        },
      ],
    },
    policy,
    hooks: { beforeEntryGate: createEntryGate(policy, save) },
  };
}
// Opt-in strategy adapter. Deferred entry confirmations receive a new frame.
export function createEntryGate(
  policy: SpikePolicy,
  save: (audit: Audit) => void | Promise<void>,
) {
  const thresholds = Object.freeze({ ...policy });
  validatePolicy(thresholds);
  return async ({ providers, decision }: GateContext) => {
    const intent =
      decision.orderPlan.positionIntent === 'increase' ? 'increase' : 'new';
    if (intent !== 'new') return { allow: true } as const;
    const feed = selectFeed(providers ?? {}, thresholds);
    if (!feed || !providers)
      throw Error('AssetFeed input is not bound to the strategy');
    const result = beforeEntryGate(
      providers[feed.id],
      intent,
      {
        ...thresholds,
        dataset: feed.id,
        projectionVersion: feed.projectionVersion,
      },
      decision.signal?.dataDecision?.snapshot?.hash,
    );
    if (!result.allow) await save(result.audit);
    return result;
  };
}
// Daily prevalence uses the first eligible decision per symbol and day.
// Count every new entry separately, using the revision visible at its own time.
export type SpikeDecision = {
  symbol: string;
  intent: Intent;
  inputs: Readonly<Record<string, Slice>>;
  snapshot: { hash: string } | null;
};
export function diagnoseSpikes(
  decisions: readonly SpikeDecision[],
  policy: SpikePolicy,
) {
  validatePolicy(policy);
  const days = new Map<string, boolean>();
  const bySymbol = new Map<
    string,
    {
      observations: number;
      missing: number;
      missingEntries: number;
      entries: number;
      wouldReject: number;
    }
  >();
  const reasons = new Map<string, number>();
  let selected: string | undefined;
  let entries = 0,
    wouldReject = 0,
    missing = 0;
  const rows = decisions.map((d) => {
    const feed = selectFeed(d.inputs, policy);
    if (feed && selected && selected !== feed.id)
      throw Error('Mixed AssetFeed datasets in report');
    selected ??= feed?.id;
    return { d, feed, slice: feed ? d.inputs[feed.id] : undefined };
  });
  for (const { d, feed, slice } of rows.sort(
    (a, b) => (a.slice?.asOf ?? 0) - (b.slice?.asOf ?? 0),
  )) {
    const counts = bySymbol.get(d.symbol) ?? {
      observations: 0,
      missing: 0,
      missingEntries: 0,
      entries: 0,
      wouldReject: 0,
    };
    bySymbol.set(d.symbol, counts);
    counts.observations++;
    const result = beforeEntryGate(
      slice,
      'new',
      feed
        ? {
            ...policy,
            dataset: feed.id,
            projectionVersion: feed.projectionVersion,
          }
        : policy,
      d.snapshot?.hash,
    );
    if (!result.audit) {
      missing++;
      counts.missing++;
      if (d.intent === 'new') counts.missingEntries++;
      const reason =
        slice?.missing?.mentionsMultiple ??
        (slice?.status === 'available' ? 'invalid' : slice?.status) ??
        'not_bound';
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      continue;
    }
    const key = d.symbol + ':' + result.audit.date;
    if (!days.has(key)) days.set(key, !result.allow);
    if (d.intent === 'new') {
      entries++;
      counts.entries++;
      if (!result.allow) {
        wouldReject++;
        counts.wouldReject++;
      }
    }
  }
  const spikes = [...days.values()].filter(Boolean).length;
  const summary = {
    days: days.size,
    spikes,
    share: days.size ? spikes / days.size : null,
    entries,
    wouldReject,
    missing,
  };
  return {
    summary,
    dataset: selected ?? null,
    symbols: bySymbol.size,
    coveredSymbols: [...bySymbol.values()].filter(
      (x) => x.observations > x.missing,
    ).length,
    observations: decisions.length,
    missingEntries: [...bySymbol.values()].reduce(
      (sum, item) => sum + item.missingEntries,
      0,
    ),
    missingReasons: Object.fromEntries(reasons),
    bySymbol: Object.fromEntries(bySymbol),
  };
}
export function reportSpikes(
  decisions: readonly SpikeDecision[],
  policy: SpikePolicy,
) {
  return diagnoseSpikes(decisions, policy).summary;
}
