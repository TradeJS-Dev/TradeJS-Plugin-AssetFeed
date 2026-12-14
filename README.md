# AssetFeed for TradeJS

[По-русски](README.ru.md)

Compare yesterday's mention count with the preceding 28 UTC days. With 120 mentions against a mean of 40 the multiple is 3. The separate sentiment series can be missing without affecting this calculation.

## Setup

Use Node.js 24, Yarn 4, PostgreSQL and a [TradeJS](https://github.com/TradeJS-Dev/TradeJS) build with discrete feature projections from ADR 0009. TradeJS 3.1.30 predates this contract. Build a local archive in the package directory.

```sh
yarn install --immutable
yarn checks
yarn pack -o tradejs-plugin-assetfeed-0.1.0.tgz
```

1. In a test Project, run `yarn add file:../tradejs-plugin-assetfeed/tradejs-plugin-assetfeed-0.1.0.tgz`.
2. Add `'@tradejs/plugin-assetfeed'` to `dataProviders` in `tradejs.config.ts`. Keep `dataProviderScope` stable and unique to the project and its license.
3. Use `observeInputs` from this package as the strategy's `dataInputs`. In `observe` mode, the values appear in `decision.inputs` and have no effect on trading.

## Daily collection

Give only the collector `TRADEJS_DATA_ASSETFEED_API_KEY` for [REST v2](https://assetfeed.com/docs/rest). `planCollection(symbols, asOf)` separates unknown symbols from supported jobs. Version 1 covers BTCUSDT → bitcoin from 14 December 2026. Each job checks all matching directory pages. It never substitutes market sentiment. Stop on `credits_exhausted` until the reported reset. Check hourly and credit limits separately.

`assetfeed.mentions` returns `mentions1d`, `mentionsBaseline` and `mentionsMultiple`. A missing day or zero mean prevents a ratio. `assetfeed.sentiment` returns `sentimentIndex` from 0 to 100 or a missing value. Set `days` to 7, 30, 90 or 365 according to your plan. Allow `baselineDays + 2` points including today, or accumulate daily observations. For diagnostic backfill supply a positive `reconstructionDelayMs`.

## Optional strategy filter

`reportSpikes(decisions, policy)` expects saved decisions with `symbol` and `intent`. It counts the first usable observation per asset and date, plus every eligible new entry. To enable the filter explicitly, declare all three mention fields in `contextRequirements.dataProviders` with both versions set to 1. Bind that dataset as `required`. Use `createEntryGate(policy, saveAudit)` as the strategy's `hooks.beforeEntryGate`. The callback stores rejected entries with the snapshot, date, values and policy. Deferred confirmation uses its own projection. Increases and exits are outside the filter.

The pure `beforeEntryGate(slice, 'new', policy, snapshotHash)` checks both inclusive thresholds. For tests only, use `{ version: 1, minMentions: 100, spikeMultiplier: 3 }`. Version the policy and package dependency in the strategy before use.

## Example requests

```sh
to=$(node -p 'Math.floor(Date.now()/86400000)*86400000')
from=$((to - 29 * 86400000))
for dataset in assetfeed.mentions assetfeed.sentiment; do
  yarn exec tradejs data:sync --dataset "$dataset" --subjects bitcoin --from "$from" --to "$to" --maxRequests 5
done
```

## Verification

Check your access and storage rights before collecting. Times use UTC milliseconds with an exclusive upper bound. The `maxRequests` budget includes retries. Keep the report's `snapshot` for exact replay. Reconstructed data is diagnostic only.

From a Project with a test PostgreSQL connection in `.env`, run the type, archive and replay checks. This test uses temporary tables and synthetic HTTP responses.

```sh
export TRADEJS_FRAMEWORK_REPOSITORY_ROOT=/path/to/TradeJS
node --env-file=.env --test ../tradejs-plugin-assetfeed/test/archive.integration.mjs
```

[MIT license](LICENSE)
