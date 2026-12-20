import type {
  DataInput,
  DataProviderPlugin,
  StrategyHookBeforeEntryGateContext,
  StrategyHookGateResult,
  StrategyManifest,
} from '@tradejs/types';
import * as plugin from '@tradejs/plugin-assetfeed';
plugin satisfies DataProviderPlugin;
plugin.observeInputs satisfies readonly (DataInput & {
  projectionVersion: 1;
})[];
const delayed = plugin.mentionsInput(2);
const optional = { ...delayed, mode: 'optional' } satisfies DataInput;
const policy = { version: 1, minMentions: 100, spikeMultiplier: 3 };
type Gate = (
  ctx: StrategyHookBeforeEntryGateContext,
) => Promise<StrategyHookGateResult>;
plugin.createEntryGate(policy, () => {}) satisfies Gate;
plugin.createEntryGate(
  { ...policy, projectionVersion: optional.projectionVersion },
  () => {},
) satisfies Gate;

const filter = plugin.createMentionFilter(
  plugin.bybitMentionsInput(2),
  policy,
  () => {},
);
filter.hooks satisfies StrategyManifest['hooks'];
filter.contextRequirements satisfies StrategyManifest['contextRequirements'];
filter.dataInputs satisfies readonly DataInput[];
plugin.bybitSentimentInput satisfies DataInput;
