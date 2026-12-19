/**
 * Imported by infra.eval.ts after .env is loaded and before the app is.
 *
 * The blanket per-IP flood limit (120 requests a minute) is not what the infra evals measure, and
 * the whole run comes from one address, so it is lifted here. The limits under test, per client
 * in Redis and per IP on the AI routes, keep their real values.
 */
process.env.RATE_LIMIT_PER_MINUTE = "100000";
