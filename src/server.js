const express = require("express");
const pino = require("pino");
const pinoHttp = require("pino-http");
const { randomUUID } = require("node:crypto");

const { createInMemoryStore, handleEvent, EVENTS } = require("./fsm");
const { createMetrics } = require("./metrics");
const { createDegradationTracker } = require("./degradation");

const PORT = Number(process.env.PORT || 3000);

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  base: null,
  timestamp: pino.stdTimeFunctions.isoTime,
});

const app = express();
app.use(express.json({ limit: "256kb" }));

// correlationId: prefer header -> body -> generated
app.use(
  pinoHttp({
    logger,
    genReqId(req) {
      return (
        req.headers["x-correlation-id"] ||
        req.headers["x-request-id"] ||
        req.headers["x-corr-id"] ||
        randomUUID()
      );
    },
    customProps(req) {
      return { correlationId: req.id };
    },
  })
);

const store = createInMemoryStore();
const metrics = createMetrics();
const degradation = createDegradationTracker();

function asString(v) {
  if (v === undefined || v === null) return "";
  return String(v);
}

app.get("/health/live", (req, res) => {
  res.status(200).json({
    ok: true,
    status: "live",
    correlationId: req.id,
    time: new Date().toISOString(),
  });
});

app.get("/health/ready", (req, res) => {
  const snap = degradation.snapshot();
  const ready = !snap.criticallyDegraded;
  metrics.readiness.set(ready ? 1 : 0);
  res.status(ready ? 200 : 503).json({
    ok: ready,
    status: ready ? "ready" : "not_ready",
    correlationId: req.id,
    degradation: snap,
    time: new Date().toISOString(),
  });
});

app.get("/metrics", async (req, res) => {
  res.set("Content-Type", metrics.client.register.contentType);
  res.status(200).send(await metrics.client.register.metrics());
});

app.get("/process/:processKey", (req, res) => {
  const processKey = asString(req.params.processKey);
  const p = store.get(processKey);
  if (!p) {
    return res.status(404).json({
      ok: false,
      correlationId: req.id,
      error: "process_not_found",
      processKey,
    });
  }
  return res.status(200).json({
    ok: true,
    correlationId: req.id,
    process: {
      processKey: p.processKey,
      state: p.state,
      data: p.data,
      history: p.history,
      processedCount: p.processed.size,
    },
  });
});

/**
 * Main educational endpoint.
 * Body:
 * {
 *   "processKey": "room-101|2026-04-24T10:00Z",
 *   "idempotencyKey": "evt-0001",
 *   "eventType": "RESERVE_ROOM" | "BOOK_CALENDAR" | "SEND_NOTIFICATION" | "CONFIRM",
 *   "payload": {...},
 *   "correlationId": "optional (if not using header)",
 *   "simulateFailure": { "step": "BOOK_CALENDAR" } // optional
 * }
 */
app.post("/events", async (req, res) => {
  const body = req.body || {};
  const correlationId = body.correlationId ? asString(body.correlationId) : req.id;
  const childLogger = req.log.child({ correlationId });

  try {
    const result = await handleEvent({
      store,
      processKey: asString(body.processKey),
      idempotencyKey: asString(body.idempotencyKey),
      correlationId,
      eventType: asString(body.eventType),
      payload: body.payload,
      simulateFailure: body.simulateFailure,
      logger: childLogger,
      metrics,
      degradation,
    });

    res
      .status(result.statusCode || 200)
      .json({ correlationId, ...(result.body || { ok: true }) });
  } catch (e) {
    const statusCode = Number(e && e.statusCode) || 500;
    childLogger.error(
      { correlationId, statusCode, err: { message: e.message, details: e.details } },
      "request_failed"
    );
    res.status(statusCode).json({
      ok: false,
      correlationId,
      error: e.message || "unknown_error",
      details: e.details,
      hint:
        statusCode === 409
          ? `Valid order: ${EVENTS.RESERVE_ROOM} -> ${EVENTS.BOOK_CALENDAR} -> ${EVENTS.SEND_NOTIFICATION} -> ${EVENTS.CONFIRM}`
          : undefined,
    });
  }
});

app.get("/", (req, res) => {
  res.status(200).json({
    ok: true,
    service: "booking-fsm",
    correlationId: req.id,
    endpoints: ["/events", "/process/:processKey", "/metrics", "/health/live", "/health/ready"],
  });
});

app.listen(PORT, () => {
  logger.info({ port: PORT }, "server_started");
});

