const { performance } = require("node:perf_hooks");

/**
 * ProcessKey uniquely identifies a process (room booking).
 * IdempotencyKey uniquely identifies an event within the process.
 *
 * This module is intentionally in-memory only (educational task).
 */

const STATES = Object.freeze({
  INIT: "INIT",
  ROOM_RESERVED: "ROOM_RESERVED",
  CALENDAR_BOOKED: "CALENDAR_BOOKED",
  NOTIFICATION_SENT: "NOTIFICATION_SENT",
  COMPLETED: "COMPLETED",
});

const EVENTS = Object.freeze({
  RESERVE_ROOM: "RESERVE_ROOM",
  BOOK_CALENDAR: "BOOK_CALENDAR",
  SEND_NOTIFICATION: "SEND_NOTIFICATION",
  CONFIRM: "CONFIRM",
});

function nowIso() {
  return new Date().toISOString();
}

function createInMemoryStore() {
  /** @type {Map<string, any>} */
  const processes = new Map();

  return {
    get(processKey) {
      return processes.get(processKey);
    },
    set(processKey, process) {
      processes.set(processKey, process);
    },
    has(processKey) {
      return processes.has(processKey);
    },
    entries() {
      return processes.entries();
    },
  };
}

function createProcess(processKey) {
  return {
    processKey,
    state: STATES.INIT,
    data: {
      roomReserved: false,
      calendarBooked: false,
      notificationSent: false,
    },
    processed: new Map(), // idempotencyKey -> { response, at }
    history: [],
  };
}

function canTransition(state, eventType) {
  switch (state) {
    case STATES.INIT:
      return eventType === EVENTS.RESERVE_ROOM;
    case STATES.ROOM_RESERVED:
      return eventType === EVENTS.BOOK_CALENDAR;
    case STATES.CALENDAR_BOOKED:
      return eventType === EVENTS.SEND_NOTIFICATION;
    case STATES.NOTIFICATION_SENT:
      return eventType === EVENTS.CONFIRM;
    case STATES.COMPLETED:
      return false;
    default:
      return false;
  }
}

/**
 * Execute one step; can throw to simulate partial failure.
 * Compensation rule for this assignment:
 * - if BOOK_CALENDAR fails, compensate ROOM_RESERVED (release room) to bring process back to INIT.
 */
async function handleEvent({
  store,
  processKey,
  idempotencyKey,
  correlationId,
  eventType,
  payload,
  simulateFailure,
  logger,
  metrics,
  degradation,
}) {
  if (!processKey || typeof processKey !== "string") {
    const err = new Error("processKey must be a non-empty string");
    err.statusCode = 400;
    throw err;
  }
  if (!idempotencyKey || typeof idempotencyKey !== "string") {
    const err = new Error("idempotencyKey must be a non-empty string");
    err.statusCode = 400;
    throw err;
  }
  if (!eventType || typeof eventType !== "string") {
    const err = new Error("eventType must be a non-empty string");
    err.statusCode = 400;
    throw err;
  }

  let process = store.get(processKey);
  if (!process) {
    process = createProcess(processKey);
    store.set(processKey, process);
  }

  const existing = process.processed.get(idempotencyKey);
  if (existing) {
    metrics.duplicateDeliveries.inc();
    logger.info(
      {
        correlationId,
        processKey,
        idempotencyKey,
        eventType,
        state: process.state,
        at: existing.at,
      },
      "duplicate_delivery_ignored"
    );
    return {
      statusCode: existing.statusCode,
      body: { ...existing.body, duplicate: true },
    };
  }

  if (!Object.values(EVENTS).includes(eventType)) {
    const err = new Error(`unknown eventType: ${eventType}`);
    err.statusCode = 400;
    throw err;
  }

  const fromState = process.state;
  if (!canTransition(fromState, eventType)) {
    const err = new Error(
      `invalid transition: state=${fromState} eventType=${eventType}`
    );
    err.statusCode = 409;
    throw err;
  }

  const step = eventType;
  const startedAt = performance.now();

  const recordTransition = ({ toState, ok, errorMessage }) => {
    const elapsedMs = performance.now() - startedAt;
    metrics.stepLatency.observe({ step }, elapsedMs);
    metrics.transitionsTotal.inc({
      from: fromState,
      to: toState,
      event: eventType,
      outcome: ok ? "success" : "error",
    });
    if (!ok) {
      metrics.transitionsErrors.inc({ from: fromState, event: eventType });
    }

    process.history.push({
      at: nowIso(),
      correlationId,
      idempotencyKey,
      eventType,
      fromState,
      toState,
      ok,
      elapsedMs: Math.round(elapsedMs),
      errorMessage,
    });

    degradation.note(ok);
  };

  const persistIdempotency = ({ statusCode, body }) => {
    process.processed.set(idempotencyKey, { statusCode, body, at: nowIso() });
    return { statusCode, body };
  };

  try {
    if (simulateFailure && simulateFailure.step === eventType) {
      const err = new Error("simulated_step_failure");
      err.simulated = true;
      throw err;
    }

    let toState = fromState;
    if (eventType === EVENTS.RESERVE_ROOM) {
      process.data.roomReserved = true;
      toState = STATES.ROOM_RESERVED;
      process.state = toState;
    } else if (eventType === EVENTS.BOOK_CALENDAR) {
      // pretend we call calendar system
      process.data.calendarBooked = true;
      toState = STATES.CALENDAR_BOOKED;
      process.state = toState;
    } else if (eventType === EVENTS.SEND_NOTIFICATION) {
      process.data.notificationSent = true;
      toState = STATES.NOTIFICATION_SENT;
      process.state = toState;
    } else if (eventType === EVENTS.CONFIRM) {
      toState = STATES.COMPLETED;
      process.state = toState;
    }

    logger.info(
      {
        correlationId,
        processKey,
        idempotencyKey,
        eventType,
        fromState,
        toState,
        payload,
      },
      "transition_success"
    );
    recordTransition({ toState, ok: true });
    return persistIdempotency({
      statusCode: 200,
      body: {
        ok: true,
        processKey,
        state: process.state,
        fromState,
        toState,
      },
    });
  } catch (e) {
    // Compensation rule: if BOOK_CALENDAR fails, release room and move back to INIT.
    let compensated = false;
    if (eventType === EVENTS.BOOK_CALENDAR && process.state === STATES.ROOM_RESERVED) {
      // Since we only move state on success, the state is still ROOM_RESERVED here.
      process.data.roomReserved = false;
      process.state = STATES.INIT;
      compensated = true;
      metrics.compensations.inc({ kind: "RELEASE_ROOM" });
      logger.warn(
        {
          correlationId,
          processKey,
          idempotencyKey,
          failedEvent: eventType,
          compensation: "RELEASE_ROOM",
          toState: process.state,
        },
        "compensation_applied"
      );
      process.history.push({
        at: nowIso(),
        correlationId,
        idempotencyKey,
        eventType: "COMPENSATE_RELEASE_ROOM",
        fromState: STATES.ROOM_RESERVED,
        toState: STATES.INIT,
        ok: true,
        elapsedMs: 0,
        errorMessage: null,
      });
    }

    const errorMessage = e && e.message ? String(e.message) : "unknown_error";
    logger.error(
      {
        correlationId,
        processKey,
        idempotencyKey,
        eventType,
        fromState,
        state: process.state,
        compensated,
        errorMessage,
        simulated: Boolean(e && e.simulated),
      },
      "transition_error"
    );
    recordTransition({ toState: process.state, ok: false, errorMessage });

    const body = {
      ok: false,
      processKey,
      state: process.state,
      fromState,
      eventType,
      compensated,
      error: errorMessage,
    };

    // Persist error outcome to make re-deliveries stable/idempotent.
    persistIdempotency({ statusCode: 500, body });

    const err = new Error(errorMessage);
    err.statusCode = 500;
    err.details = {
      processKey,
      state: process.state,
      fromState,
      eventType,
      compensated,
    };
    throw err;
  }
}

module.exports = {
  STATES,
  EVENTS,
  createInMemoryStore,
  handleEvent,
};

