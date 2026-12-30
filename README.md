# AssetFeed for TradeJS

[По-русски](README.ru.md)

Compare a coin’s daily mention count with the mean of the preceding 28 UTC days. With 120 mentions against a mean of 40 the multiple is 3. The plugin starts in observation mode. Measure the effect on trading results separately.

> **[Trading risks](https://docs.tradejs.dev/introduction/trading-risks)**
>
> Data can be delayed or incomplete. The data and examples do not constitute investment advice. Trading can result in losses.

## Choose a day

[AssetFeed confirmed](https://github.com/TradeJS-Dev/TradeJS/issues/107#issuecomment-7792368501) a 24-hour delay for free keys. Paid keys receive yesterday’s summary by 12:00 UTC. Set `--plan` and choose the matching strategy input.

| `--plan`         | First attempt UTC | Target day   | Strategy input          |
| ---------------- | ----------------- | ------------ | ----------------------- |
| `free`           | 00:00             | Two days ago | `bybitMentionsInput(2)` |
| `lite` or `paid` | 12:00             | Yesterday    | `bybitMentionsInput(1)` |
| `pro`            | 06:00             | Yesterday    | `bybitMentionsInput(1)` |
| `ultra`          | 00:15             | Yesterday    | `bybitMentionsInput(1)` |

Early attempts follow [plan delays](https://assetfeed.com/pricing). A decision can only use observations already received. On December 20, version 1 waits for December 19 and version 2 checks December 18. Each has a separate archive. The plugin never substitutes a nearby date.

## Install

Use Node.js 24, Yarn 4 and compatible `@tradejs/node`, `@tradejs/infra` and `@tradejs/types` packages in the `^3.1.31-beta.352` range. The archive requires PostgreSQL. Install the [npm package](https://www.npmjs.com/package/@tradejs/plugin-assetfeed) from your TradeJS Project directory.

```sh
yarn add @tradejs/plugin-assetfeed
```

In `tradejs.config.ts` add `'@tradejs/plugin-assetfeed'` to `dataProviders` and set a stable `dataProviderScope` for the project and its access terms.

Start in observation mode. Use this `dataInputs` in your strategy configuration for a free key.

```ts
import { bybitMentionsInput } from '@tradejs/plugin-assetfeed';

const dataInputs = [bybitMentionsInput(2)];
```

## Check access and collect

Run these commands from the Project. Supply `TRADEJS_DATA_ASSETFEED_API_KEY` only through the collector environment. For `sync` and `watch` also supply the `PG_*` database settings. To load a local `.env`, replace `yarn exec tradejs-assetfeed` with `node --env-file=.env ./node_modules/@tradejs/plugin-assetfeed/dist/cli.js`.

```sh
yarn exec tradejs-assetfeed check --plan free --symbols BTCUSDT --maxRequests 5
yarn exec tradejs-assetfeed symbols
yarn exec tradejs-assetfeed sync --plan free --symbols BTCUSDT,ETHUSDT --maxRequests 10
yarn exec tradejs-assetfeed watch --plan free --symbols BTCUSDT,ETHUSDT --maxRequests 10
```

- `check` queries AssetFeed for one coin without writing to the database. Check `slug`, the number of days `received`, `targetAvailable` and the remaining `limits`. This command spends a separate request budget.
- `symbols` reads all pages of the [Bybit instrument directory](https://bybit-exchange.github.io/docs/v5/market/instrument) without an AssetFeed key. It keeps trading crypto perpetuals quoted and settled in USDT.
- `sync` makes one pass. Before the scheduled start it returns `waitingUntil`. Run `watch` as a separate process to refresh the list daily and check the queue every 15 minutes until stopped.
- Without `--symbols` the collector uses the full Bybit list. Alternatively pass `--instruments path.json` containing a flat array of `result.list` objects from all pages. Explicit `--symbols` skips exchange status checks. Use previously verified contracts.

For `1000PEPEUSDT` the plugin looks up `PEPE`. For `1INCHUSDT` it keeps `1INCH`. The [AssetFeed directory](https://assetfeed.com/docs/market-data) must contain exactly one matching ticker across all pages. The collector stores the `slug` and numeric `assetId` with each observation and checks that the calculation covers a single asset.

### Limits and gaps

`--maxRequests` caps AssetFeed requests per UTC day across `sync` and `watch` in one Project and `dataProviderScope`. The minimum is 2. Searches, pagination, series and retries count. The collector processes one job at a time, reserves up to 12 requests per job and records actual usage on success. A failure without a usage count consumes the full reservation. Use a short list on a small budget. The free plan's 100 monthly credits do not imply 100 requests.

Missing target days and temporary failures are eligible for another attempt after 30 minutes, up to three attempts per dataset and symbol per day. For `pro` and `ultra` the last mentions attempt is reserved for 12:00 UTC or later. The collector respects the reported hourly balance and waits for the specified reset after `credits_exhausted`. State lives under `data/assetfeed/`. If a crash leaves a `.lock` file, verify that its recorded PID is no longer running before removing it.

The report groups jobs by `status`. `complete` means all dates are in the archive. `warming` indicates an incomplete baseline, `pending` a missing target day, `ambiguous` multiple matches and `unmapped` no match. `budget` marks jobs that ran out of requests and `waiting` those still in the queue. JSON timestamps use Unix milliseconds.

Mentions require 29 consecutive days. The default `days: 'auto'` lets the API choose the depth. Short histories accumulate through daily collection. The optional `--sentiment` flag spends additional requests to collect yesterday’s index for `bybitSentimentInput`. The 0–100 index is observation-only. Missing sentiment does not affect mentions.

## Evaluate and filter

In `decision.inputs[dataset]` inspect the count `mentions1d`, mean `mentionsBaseline` and ratio `mentionsMultiple`. A missing day or zero mean leaves the ratio unknown. `periodEnd` is UTC midnight immediately after the target day.

The example uses test thresholds. `createMentionFilter` takes the dataset and projection version from a single input. The `version` field identifies the threshold rule.

```ts
import {
  bybitMentionsInput,
  createMentionFilter,
  diagnoseSpikes,
  type SpikeDecision,
} from '@tradejs/plugin-assetfeed';

const filter = createMentionFilter(
  bybitMentionsInput(2),
  { version: 1, minMentions: 100, spikeMultiplier: 3 },
  (audit) => console.log(audit),
);

const evaluate = (decisions: SpikeDecision[]) =>
  diagnoseSpikes(decisions, filter.policy);
```

Pass stored decisions with `symbol`, `intent`, `inputs` and `snapshot` to `evaluate`. The report lists the number of symbols with usable observations (`coveredSymbols`), reasons for missing data (`missingReasons`), new entries without data (`missingEntries`) and counts per symbol (`bySymbol`). Daily prevalence uses the first usable observation per symbol and day. `summary.wouldReject` counts each new entry separately.

To enable filtering, configure `filter.dataInputs` and merge `filter.contextRequirements` and `filter.hooks.beforeEntryGate` into the strategy manifest, preserving any existing requirements and hooks. Pin the dependency and rule in the strategy package. Persist the rejection audit with its snapshot in place of console logging.

In `optional` mode incomplete observations allow entry. Meeting both thresholds inclusively rejects only new entries. Deferred entries are checked again at confirmation. Missing bindings and version conflicts raise explicit errors. In `required` mode TradeJS itself may block new entries and position increases while waiting for data.

## Compatibility and retention

Schema 2 uses `assetfeed.bybitMentions`, `assetfeed.bybitMentionsD2` and `assetfeed.bybitSentiment`. Existing `BTCUSDT` → `bitcoin` archives keep `mentionsInput(1)`, `mentionsInput(2)`, `observeInputs` and `planCollection(symbols, asOf, version)`. These use schema 1 with separate datasets `assetfeed.mentions`, `assetfeed.mentionsD2` and `assetfeed.sentiment`. The new collector populates schema 2 only.

AssetFeed permits storing responses for your own project. This confirmation does not cover redistribution. Keep the `snapshot` and decision records for exact replay. For `data:backfill` set `reconstructionDelayMs` from the end of each UTC day. Conservative estimates are `43200000` (12 hours) for paid keys and `86400000` (24 hours) for free keys. Reconstructed data is diagnostic only.

## Development checks

To test a local build, run these commands in the plugin repository.

```sh
yarn install --immutable
yarn checks
yarn pack -o tradejs-plugin-assetfeed.tgz
```

In a neighboring test Project, install the archive with `yarn add file:../tradejs-plugin-assetfeed/tradejs-plugin-assetfeed.tgz`.

From a Project with TradeJS installed and a test PostgreSQL connection in `.env`, verify the types, archive, offline replay and packaged commands. These tests use temporary tables and simulated HTTP responses.

```sh
export TRADEJS_FRAMEWORK_REPOSITORY_ROOT="$PWD"
node --env-file=.env --test --test-concurrency=1 ../tradejs-plugin-assetfeed/test/*.integration.mjs
```

[MIT license](LICENSE)
