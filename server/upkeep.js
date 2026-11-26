// Due dates for occasional chores ("every 2 months") and yearly seasonal ones ("by Nov 1").

const DAY = 86_400_000;
export const SEASON_LEAD_DAYS = 30;   // a yearly chore shows as due this long before its date
const SEASON_DONE_DAYS = 60;          // doing it this soon before the date counts for that year
const SEASON_GIVE_UP_DAYS = 90;       // this long after the date, stop nagging until next year

/**
 * state: 'overdue' | 'due' (soon) | 'ok' | 'later' (a yearly chore that's months away)
 * dueAt: ms timestamp. Yearly dates use noon UTC, which is the right calendar day everywhere
 * in the Americas and Europe.
 */
export function upkeepStatus(config, lastDoneAt, now) {
  if (config.month) {
    const year = new Date(now).getUTCFullYear();
    let dueAt = null;
    for (const y of [year - 1, year, year + 1, year + 2]) {
      const date = Date.UTC(y, config.month - 1, config.day, 12);
      if (lastDoneAt && lastDoneAt >= date - SEASON_DONE_DAYS * DAY) continue; // done for that year
      if (now > date + SEASON_GIVE_UP_DAYS * DAY) continue; // season long gone
      dueAt = date;
      break;
    }
    const state = now > dueAt ? 'overdue' : dueAt - now <= SEASON_LEAD_DAYS * DAY ? 'due' : 'later';
    return { state, dueAt, yearly: true };
  }

  const dueAt = Math.max(lastDoneAt ?? 0, config.since ?? 0) + config.everyDays * DAY;
  const left = dueAt - now;
  const soon = Math.max(2 * DAY, config.everyDays * DAY * 0.15);
  return { state: left < 0 ? 'overdue' : left <= soon ? 'due' : 'ok', dueAt, yearly: false };
}

/**
 * Key for the reminder this status calls for, or null for none. Each key is sent once.
 * Regular chores get one reminder when they come due; yearly ones get a heads-up when
 * their window opens and another if the date passes.
 */
export function reminderKey(status, now) {
  const day = new Date(status.dueAt).toISOString().slice(0, 10);
  if (status.yearly) {
    if (status.state === 'overdue') return `late:${day}`;
    if (status.state === 'due') return `soon:${day}`;
    return null;
  }
  return status.dueAt - now <= 86_400_000 ? `due:${day}` : null;
}
