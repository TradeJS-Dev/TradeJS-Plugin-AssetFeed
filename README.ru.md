# AssetFeed для TradeJS

[English](README.md)

Сравните число упоминаний за вчера со средним за предыдущие 28 суток UTC. Если вчера было 120 упоминаний, а в среднем 40, отношение равно 3. Пропуск индекса настроений не влияет на расчёт упоминаний.

## Подключение

Нужны Node.js 24, Yarn 4, PostgreSQL и сборка [TradeJS](https://github.com/TradeJS-Dev/TradeJS) с поддержкой `discrete` из ADR 0009. Типы TradeJS 3.1.30 ещё не содержат этого контракта. Соберите локальный архив в каталоге пакета.

```sh
yarn install --immutable
yarn checks
yarn pack -o tradejs-plugin-assetfeed-0.1.0.tgz
```

1. В тестовом Project выполните `yarn add file:../tradejs-plugin-assetfeed/tradejs-plugin-assetfeed-0.1.0.tgz`.
2. В `tradejs.config.ts` добавьте `'@tradejs/plugin-assetfeed'` в `dataProviders`. Задайте постоянное значение `dataProviderScope` для этого проекта и условий доступа.
3. Передайте `observeInputs` из пакета в `dataInputs` стратегии. Режим `observe` сохраняет значения в `decision.inputs`. На торговые решения он не влияет.

## Ежедневный сбор

Передавайте `TRADEJS_DATA_ASSETFEED_API_KEY` только сборщику [REST v2](https://assetfeed.com/docs/rest). `planCollection(symbols, asOf)` разделяет задания и неизвестные тикеры. Первая версия поддерживает BTCUSDT → bitcoin с 14 декабря 2026 года. Сборщик проверяет все страницы поиска. Общерыночный индекс вместо монеты не используется. При `credits_exhausted` остановите опрос до указанного сброса. Почасовой лимит и кредиты учитываются отдельно.

`assetfeed.mentions` возвращает `mentions1d`, `mentionsBaseline` и `mentionsMultiple`. Пропуск суток или нулевое среднее исключают расчёт отношения. В `assetfeed.sentiment` поле `sentimentIndex` принимает значения от 0 до 100 либо отсутствует. Выберите `days` из 7, 30, 90 и 365 по тарифу. Нужно `baselineDays + 2` точек с учётом сегодня. Базу можно накопить ежедневным сбором. Для восстановления истории укажите положительную задержку `reconstructionDelayMs`.

## Отдельный фильтр стратегии

Передайте в `reportSpikes(decisions, policy)` сохранённые решения с полями `symbol` и `intent`. Отчёт учитывает первое пригодное наблюдение по каждой монете за день и отдельно считает все новые входы. Для включения фильтра укажите три поля упоминаний в `contextRequirements.dataProviders` с обеими версиями 1. Подключите набор в режиме `required`. Передайте `createEntryGate(policy, saveAudit)` в `hooks.beforeEntryGate` стратегии. Функция `saveAudit` сохраняет снимок, дату, значения и пороги при отказе. При отложенном подтверждении используется свежая сводка. Увеличение и выход остаются вне правила.

Чистая функция `beforeEntryGate(slice, 'new', policy, snapshotHash)` проверяет оба порога включительно. Пример только для теста — `{ version: 1, minMentions: 100, spikeMultiplier: 3 }`. Версию правила и зависимость нужно закрепить в пакете стратегии.

## Пример запросов

```sh
to=$(node -p 'Math.floor(Date.now()/86400000)*86400000')
from=$((to - 29 * 86400000))
for dataset in assetfeed.mentions assetfeed.sentiment; do
  yarn exec tradejs data:sync --dataset "$dataset" --subjects bitcoin --from "$from" --to "$to" --maxRequests 5
done
```

## Проверка

Проверьте разрешение на сбор и хранение данных до первого запроса. Время в командах задаётся в миллисекундах UTC, правая граница исключается. Бюджет `maxRequests` включает повторы. Для точного повтора сохраните `snapshot` из отчёта. Реконструкция доступна только в диагностическом режиме.

Из Project с настройками тестового PostgreSQL в `.env` запустите проверку типов, записи и повтора. Тест использует временные таблицы и искусственные ответы HTTP.

```sh
export TRADEJS_FRAMEWORK_REPOSITORY_ROOT=/path/to/TradeJS
node --env-file=.env --test ../tradejs-plugin-assetfeed/test/archive.integration.mjs
```

[Лицензия MIT](LICENSE)
