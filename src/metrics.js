const client = require("prom-client");

function createMetrics() {
  client.collectDefaultMetrics();

  const transitionsTotal = new client.Counter({
    name: "fsm_transitions_total",
    help: "Total FSM transitions (success + error).",
    labelNames: ["from", "to", "event", "outcome"],
  });

  const transitionsErrors = new client.Counter({
    name: "fsm_transition_errors_total",
    help: "Total FSM transition errors.",
    labelNames: ["from", "event"],
  });

  const duplicateDeliveries = new client.Counter({
    name: "fsm_duplicate_deliveries_total",
    help: "Total number of duplicate (idempotent) deliveries ignored.",
  });

  const compensations = new client.Counter({
    name: "fsm_compensations_total",
    help: "Total number of compensations applied.",
    labelNames: ["kind"],
  });

  const stepLatency = new client.Histogram({
    name: "fsm_step_latency_ms",
    help: "Rough step latency in milliseconds.",
    labelNames: ["step"],
    buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  });

  const readiness = new client.Gauge({
    name: "service_readiness",
    help: "1 if ready, 0 if not ready.",
  });

  return {
    client,
    transitionsTotal,
    transitionsErrors,
    duplicateDeliveries,
    compensations,
    stepLatency,
    readiness,
  };
}

module.exports = { createMetrics };

