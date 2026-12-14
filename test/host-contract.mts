import type { DataInput, DataProviderPlugin } from '@tradejs/types';
import * as plugin from '@tradejs/plugin-assetfeed';
plugin satisfies DataProviderPlugin;
plugin.observeInputs satisfies readonly DataInput[];
import type {
  StrategyHookBeforeEntryGateContext,
  StrategyHookGateResult,
} from '@tradejs/types';
plugin.createEntryGate(
  { version: 1, minMentions: 100, spikeMultiplier: 3 },
  () => {},
) satisfies (
  ctx: StrategyHookBeforeEntryGateContext,
) => Promise<StrategyHookGateResult>;
