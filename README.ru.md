# AssetFeed для TradeJS

[English](README.md)

Плагин показывает, насколько чаще обычного упоминали монету за выбранные сутки UTC. Например, при 120 упоминаниях и среднем 40 за предыдущие 28 дней отношение равно 3. По умолчанию плагин только собирает наблюдения. Влияние фильтра на результат торговли нужно проверять отдельно.

> **[Риски торговли](https://docs.tradejs.dev/ru/introduction/trading-risks)**
>
> Данные и примеры не являются инвестиционными рекомендациями. Задержки и пропуски в данных могут повлиять на торговые решения и привести к убыткам.

## Какой день проверять

По [ответу AssetFeed](https://github.com/TradeJS-Dev/TradeJS/issues/107#issuecomment-7792368501) бесплатный ключ получает данные с задержкой 24 часа. На платном ключе вчерашняя сводка доступна не позднее 12:00 UTC. Укажите тариф в `--plan` и подключите соответствующий набор в стратегии.

| `--plan`          | Первая попытка UTC | День      | Вход стратегии          |
| ----------------- | ------------------ | --------- | ----------------------- |
| `free`            | 00:00              | Позавчера | `bybitMentionsInput(2)` |
| `lite` или `paid` | 12:00              | Вчера     | `bybitMentionsInput(1)` |
| `pro`             | 06:00              | Вчера     | `bybitMentionsInput(1)` |
| `ultra`           | 00:15              | Вчера     | `bybitMentionsInput(1)` |

Ранние попытки учитывают [задержки тарифов](https://assetfeed.com/pricing). В расчёт попадают только фактически полученные сводки. Например, 20 декабря версия 1 ждёт 19 декабря, а версия 2 проверяет 18 декабря. У них отдельные архивы. Пропущенный день соседним не заменяется.

## Подключение

Нужны Node.js 24, Yarn 4 и совместимые `@tradejs/node`, `@tradejs/infra`, `@tradejs/types` из диапазона `^3.1.31-beta.352`. Для архива нужен PostgreSQL. Установите [пакет из npm](https://www.npmjs.com/package/@tradejs/plugin-assetfeed) в каталоге своего TradeJS Project.

```sh
yarn add @tradejs/plugin-assetfeed
```

В `tradejs.config.ts` добавьте `'@tradejs/plugin-assetfeed'` в `dataProviders` и задайте постоянный `dataProviderScope` для проекта и условий доступа.

Начните с наблюдения. Передайте этот `dataInputs` в конфигурацию стратегии на бесплатном тарифе.

```ts
import { bybitMentionsInput } from '@tradejs/plugin-assetfeed';

const dataInputs = [bybitMentionsInput(2)];
```

## Проверка и сбор

Команды запускайте из Project. Передайте ключ `TRADEJS_DATA_ASSETFEED_API_KEY` только через окружение сборщика. Для `sync` и `watch` также нужны настройки базы `PG_*`. Если они в локальном `.env`, вместо `yarn exec tradejs-assetfeed` используйте `node --env-file=.env ./node_modules/@tradejs/plugin-assetfeed/dist/cli.js`.

```sh
yarn exec tradejs-assetfeed check --plan free --symbols BTCUSDT --maxRequests 5
yarn exec tradejs-assetfeed symbols
yarn exec tradejs-assetfeed sync --plan free --symbols BTCUSDT,ETHUSDT --maxRequests 10
yarn exec tradejs-assetfeed watch --plan free --symbols BTCUSDT,ETHUSDT --maxRequests 10
```

- `check` запрашивает у AssetFeed одну монету без записи в базу. Проверьте `slug`, число полученных дней `received`, наличие нужного дня `targetAvailable` и остатки лимитов `limits`. Эта проверка расходует отдельный бюджет запросов.
- `symbols` получает страницы [справочника Bybit](https://bybit-exchange.github.io/docs/v5/market/instrument) без ключа AssetFeed. Остаются торгующиеся бессрочные криптоконтракты с котировкой и расчётами в USDT.
- `sync` выполняет один проход. До времени первой попытки возвращает `waitingUntil`. `watch` работает до остановки, обновляет список раз в сутки и проверяет очередь каждые 15 минут. Запускайте его отдельным процессом.
- Без `--symbols` сборщик берёт весь список Bybit. Для автономного выбора передайте `--instruments path.json` с массивом объектов из `result.list` всех страниц. Явный `--symbols` пропускает проверку статуса на бирже. Указывайте только заранее проверенные контракты.

Для `1000PEPEUSDT` плагин ищет `PEPE`, для `1INCHUSDT` сохраняет `1INCH`. В [справочнике AssetFeed](https://assetfeed.com/docs/market-data) должно быть ровно одно точное совпадение тикера на всех страницах. Плагин сохраняет `slug` и числовой `assetId` вместе со сводкой и проверяет, что вся база относится к одной монете.

### Лимиты и пропуски

`--maxRequests` задаёт общий предел запросов AssetFeed за сутки UTC для `sync` и `watch` в одном Project и `dataProviderScope`. Минимум 2. Поиск, страницы, ряд и повторы расходуют бюджет. Сборщик обрабатывает задания по очереди, резервирует до 12 запросов на задание и после успеха учитывает фактический расход. При ошибке без счётчика остаётся весь резерв. При малом бюджете выбирайте короткий список. Даже 100 кредитов в месяц на бесплатном тарифе не означают 100 запросов.

Если сводки ещё нет или произошёл временный сбой, следующая попытка возможна не раньше чем через 30 минут. На один набор и символ приходится до трёх попыток в сутки. Для `pro` и `ultra` последнюю попытку получить упоминания оставляем на 12:00 UTC или позже. Сборщик учитывает почасовой остаток, при `credits_exhausted` ждёт указанного сброса. Состояние хранится в `data/assetfeed/`. Перед удалением оставшегося после аварии файла `.lock` убедитесь, что процесс с записанным в нём PID завершён.

В отчёте `status` группирует задания по результату. `complete` означает, что все даты есть в архиве. `warming` означает неполную базу, `pending` — отсутствие целевого дня, `ambiguous` — несколько совпадений, `unmapped` — ни одного. `budget` показывает, где не хватило запросов, `waiting` — что ещё не проверили. Время в JSON указано в миллисекундах Unix.

Для упоминаний нужны 29 последовательных дней. По умолчанию `days: 'auto'` оставляет глубину запроса на усмотрение API. Короткую историю плагин накапливает ежедневно. Отдельный `--sentiment` собирает вчерашний индекс настроений для `bybitSentimentInput`. Это дополнительный расход. Индекс от 0 до 100 доступен только для наблюдения, его пропуск не влияет на упоминания.

## Оценка и фильтр

В `decision.inputs[dataset]` проверьте число упоминаний `mentions1d`, среднее `mentionsBaseline` и отношение `mentionsMultiple`. При пропуске дня или нулевом среднем отношение неизвестно. `periodEnd` — полночь UTC сразу после выбранного дня.

Пример с тестовыми порогами. Функция `createMentionFilter` берёт набор и версию расчёта из одного входа. Поле `version` задаёт версию самого правила.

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

Передайте в `evaluate` сохранённые решения с `symbol`, `intent`, `inputs` и `snapshot`. Отчёт показывает монеты с пригодными наблюдениями (`coveredSymbols`), причины пропусков (`missingReasons`), новые входы без данных (`missingEntries`) и разбивку по монетам (`bySymbol`). Для частоты всплесков берётся первое пригодное наблюдение за день по монете. `summary.wouldReject` учитывает каждый новый вход отдельно.

Для включения фильтра укажите `filter.dataInputs` в конфигурации и добавьте `filter.contextRequirements` и `filter.hooks.beforeEntryGate` в манифест стратегии, сохранив существующие требования и обработчики. Закрепите зависимость и правило в пакете стратегии. Сохраняйте запись об отказе со снимком вместо вывода в консоль.

В режиме `optional` при неполных данных вход разрешён. При достижении обоих порогов включительно отклоняется только новый вход. Отложенный вход проверяется снова при подтверждении. Ошибка привязки набора или версии останавливает проверку с явным сообщением. При `required` сам TradeJS может блокировать новые входы и увеличение позиций до получения данных.

## Совместимость и хранение

Схема 2 использует `assetfeed.bybitMentions`, `assetfeed.bybitMentionsD2` и `assetfeed.bybitSentiment`. Для прежних архивов `BTCUSDT` → `bitcoin` сохранены `mentionsInput(1)`, `mentionsInput(2)`, `observeInputs` и `planCollection(symbols, asOf, version)`. Они используют схему 1 и отдельные наборы `assetfeed.mentions`, `assetfeed.mentionsD2` и `assetfeed.sentiment`. Новый сборщик наполняет только схему 2.

AssetFeed разрешили хранить ответы для собственного проекта. Подтверждение не охватывает распространение данных. Для точного повтора сохраните `snapshot` и записи решений. При `data:backfill` укажите `reconstructionDelayMs` от конца суток. Оценка для платного ключа — `43200000` (12 часов), для бесплатного — `86400000` (24 часа). Восстановленная история доступна только для диагностики.

## Проверка разработки

Для проверки локальной сборки выполните в каталоге плагина следующие команды.

```sh
yarn install --immutable
yarn checks
yarn pack -o tradejs-plugin-assetfeed.tgz
```

В соседнем тестовом Project установите архив командой `yarn add file:../tradejs-plugin-assetfeed/tradejs-plugin-assetfeed.tgz`.

Из Project с установленными пакетами TradeJS и настройками тестового PostgreSQL в `.env` запустите проверки типов, архива, повтора без сети и команд из собранного пакета. Используются временные таблицы и тестовые ответы HTTP.

```sh
export TRADEJS_FRAMEWORK_REPOSITORY_ROOT="$PWD"
node --env-file=.env --test --test-concurrency=1 ../tradejs-plugin-assetfeed/test/*.integration.mjs
```

[Лицензия MIT](LICENSE)
