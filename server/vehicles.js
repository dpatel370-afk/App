// Car maintenance status: each service can be due by miles, by time, or both (whichever first).

const DAY = 86_400_000;
const MONTH = 30.44 * DAY;

/**
 * logs: the car's visits, newest first, each { services: [ids], miles, done_at }.
 * Returns { state, last, nextMiles, milesLeft, nextAt } where state is
 * 'overdue' | 'due' | 'ok' | 'unknown' (never logged).
 */
export function serviceStatus(service, logs, currentMiles, now) {
  const last = logs.find((l) => l.services.includes(service.id));
  if (!last) return { state: 'unknown', last: null };

  const nextMiles = service.every_miles && last.miles != null ? last.miles + service.every_miles : null;
  const milesLeft = nextMiles != null && currentMiles != null ? nextMiles - currentMiles : null;
  const nextAt = service.every_months ? last.done_at + service.every_months * MONTH : null;

  const overdue = (milesLeft != null && milesLeft <= 0) || (nextAt != null && nextAt <= now);
  const soon = (milesLeft != null && milesLeft <= Math.max(500, service.every_miles * 0.1))
    || (nextAt != null && nextAt - now <= 30 * DAY);
  return {
    state: overdue ? 'overdue' : soon ? 'due' : 'ok',
    last: { miles: last.miles, done_at: last.done_at },
    nextMiles, milesLeft, nextAt,
  };
}

/** Latest known odometer reading: the highest miles logged. */
export function currentOdometer(logs) {
  let best = null;
  for (const l of logs) if (l.miles != null && (!best || l.miles > best.miles)) best = { miles: l.miles, at: l.done_at };
  return best;
}
