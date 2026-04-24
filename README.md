# Учебная веб-служба (Node.js): процесс из 4 шагов, идемпотентность, компенсация, наблюдаемость

Служба моделирует **бронирование переговорки в 4 шага**. События могут приходить повторно (повторная доставка), один из шагов может аварийно завершаться (симуляция частичного сбоя), а при сбое следующего шага выполняется **компенсация** для возврата системы в предсказуемое состояние.

## Что реализовано по заданию

- **Машина состояний**: минимум 4 состояния и переходы по событиям.
- **Хранение состояния**: в памяти по `processKey`.
- **Идемпотентность**: по `idempotencyKey` (повторная доставка возвращает тот же результат и **не меняет состояние**).
- **Компенсация**: при сбое `BOOK_CALENDAR` выполняется `RELEASE_ROOM` (откат результата шага `RESERVE_ROOM`).
- **Логи**: фиксируются переходы, повторы доставок и компенсации; в каждом сообщении есть `correlationId`.
- **Health-checks**:
  - `GET /health/live` — проверка живости.
  - `GET /health/ready` — проверка готовности (падает при критической деградации).
- **Метрики (Prometheus)**:
  - счетчики успешных и ошибочных переходов,
  - счетчик повторных доставок,
  - счетчик компенсаций,
  - грубая оценка задержки по шагам (histogram),
  - `service_readiness` (gauge).

## Быстрый старт (Windows / PowerShell)

Требования: Node.js 20+ (проверено на Node `v22.x`), npm.

```powershell
npm install
npm start
```

По умолчанию сервис поднимается на `http://localhost:3000`.

## API

### 1) Отправка события в процесс

`POST /events`

Тело запроса:

```json
{
  "processKey": "room-101|2026-04-24T10:00Z",
  "idempotencyKey": "evt-0001",
  "eventType": "RESERVE_ROOM",
  "payload": { "room": "101" },
  "correlationId": "optional",
  "simulateFailure": { "step": "BOOK_CALENDAR" }
}
```

- **processKey**: ключ процесса (строка), однозначно определяет процесс бронирования.
- **idempotencyKey**: ключ идемпотентности (строка), однозначно определяет событие в рамках процесса.
- **eventType**: тип события (один из):
  - `RESERVE_ROOM`
  - `BOOK_CALENDAR`
  - `SEND_NOTIFICATION`
  - `CONFIRM`
- **correlationId**:
  - можно передать в body,
  - или в заголовке `X-Correlation-Id`,
  - иначе будет сгенерирован автоматически.
- **simulateFailure**: опционально; чтобы искусственно “уронить” шаг.

Ответ на успешный переход (пример):

```json
{
  "correlationId": "...",
  "ok": true,
  "processKey": "...",
  "state": "ROOM_RESERVED",
  "fromState": "INIT",
  "toState": "ROOM_RESERVED"
}
```

При повторной доставке того же события (тот же `processKey` + тот же `idempotencyKey`) вернётся тот же ответ и появится флаг:

```json
{ "duplicate": true }
```

### 2) Просмотр процесса и истории

`GET /process/:processKey`

Возвращает текущее состояние, флаги данных и историю переходов (включая компенсации).

### 3) Метрики Prometheus

`GET /metrics`

Ключевые метрики:

- `fsm_transitions_total{from,to,event,outcome}`
- `fsm_transition_errors_total{from,event}`
- `fsm_duplicate_deliveries_total`
- `fsm_compensations_total{kind="RELEASE_ROOM"}`
- `fsm_step_latency_ms{step=...}`
- `service_readiness`

### 4) Health checks

- `GET /health/live`
- `GET /health/ready`

`/health/ready` становится `503`, если сервис в состоянии критической деградации (много ошибок за окно времени или подряд).

## Сценарии для демонстрации преподавателю (PowerShell)

Зададим базовый URL:

```powershell
$base = 'http://localhost:3000'
```

### Сценарий A: “счастливый путь” 4 шага

```powershell
$p = 'room-101|2026-04-24T10:00Z'

Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
  processKey=$p; idempotencyKey='evt-1'; eventType='RESERVE_ROOM'; payload=@{room='101'}
} | ConvertTo-Json -Depth 6)

Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
  processKey=$p; idempotencyKey='evt-2'; eventType='BOOK_CALENDAR'; payload=@{slot='10:00-11:00'}
} | ConvertTo-Json -Depth 6)

Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
  processKey=$p; idempotencyKey='evt-3'; eventType='SEND_NOTIFICATION'; payload=@{to='team@example.com'}
} | ConvertTo-Json -Depth 6)

Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
  processKey=$p; idempotencyKey='evt-4'; eventType='CONFIRM'; payload=@{}
} | ConvertTo-Json -Depth 6)
```

Проверка состояния:

```powershell
Invoke-RestMethod -Uri "$base/process/$p" -Method Get | ConvertTo-Json -Depth 10
```

### Сценарий B: повторная доставка (идемпотентность)

Повторим `evt-2`:

```powershell
Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
  processKey=$p; idempotencyKey='evt-2'; eventType='BOOK_CALENDAR'; payload=@{slot='10:00-11:00'}
} | ConvertTo-Json -Depth 6) | ConvertTo-Json -Depth 6
```

В ответе будет `"duplicate": true`, а состояние процесса **не изменится**.

### Сценарий C: частичный сбой + компенсация

1) Резервируем комнату  
2) Роняем `BOOK_CALENDAR` — система выполнит компенсацию `RELEASE_ROOM` и вернётся в `INIT`

```powershell
$p2 = 'room-202|2026-04-24T12:00Z'

Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
  processKey=$p2; idempotencyKey='f-1'; eventType='RESERVE_ROOM'; payload=@{room='202'}
} | ConvertTo-Json -Depth 6)

try {
  Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
    processKey=$p2; idempotencyKey='f-2'; eventType='BOOK_CALENDAR'; payload=@{slot='12:00-13:00'}
    simulateFailure=@{step='BOOK_CALENDAR'}
  } | ConvertTo-Json -Depth 6)
} catch {
  $_.ErrorDetails.Message
}

Invoke-RestMethod -Uri "$base/process/$p2" -Method Get | ConvertTo-Json -Depth 12
```

В `history` будет запись `COMPENSATE_RELEASE_ROOM`, а `state` станет `INIT`.

### Сценарий D: readiness падает при критической деградации

Сделаем 5 подряд ошибок на первом шаге (без успешных переходов между ними):

```powershell
$p3 = 'room-deg|2026-04-24T14:00Z'
for($i=1;$i -le 5;$i++){
  try {
    Invoke-RestMethod -Uri "$base/events" -Method Post -ContentType 'application/json' -Body (@{
      processKey=$p3; idempotencyKey="r-fail-$i"; eventType='RESERVE_ROOM'; payload=@{room='Y'}
      simulateFailure=@{step='RESERVE_ROOM'}
    } | ConvertTo-Json -Depth 6) | Out-Null
  } catch { }
}

Invoke-RestMethod -Uri "$base/health/ready" -Method Get
```

Ожидаемо: ответ `503` и `status: not_ready`.

## Где смотреть наблюдаемость

- **Логи**: в консоли процесса (`npm start`). Ищите сообщения:
  - `transition_success`
  - `transition_error`
  - `duplicate_delivery_ignored`
  - `compensation_applied`
  - Все они содержат `correlationId`.
- **Метрики**: `GET /metrics` (можно подключить Prometheus/Grafana, но для задания достаточно открыть endpoint).

