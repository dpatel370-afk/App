// Push reminders for upkeep chores, sent during waking hours in the household's time zone.

import { reminderKey, upkeepStatus } from './upkeep.js';

const DAY = 86_400_000;
const QUIET_BEFORE = 9;
const QUIET_FROM = 20;

function localHour(ts, tz) {
  try {
    return Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(ts));
  } catch {
    return new Date(ts).getUTCHours();
  }
}

const shortDate = (ts) => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function sinceText(lastDoneAt, now) {
  if (!lastDoneAt) return 'Not logged yet';
  const days = Math.round((now - lastDoneAt) / DAY);
  return days <= 1 ? 'Last done yesterday' : `Last done ${days} days ago`;
}

export function createReminders({ db, push, clock = Date.now }) {
  const upkeepTags = db.prepare(`SELECT t.*, h.timezone FROM tags t JOIN households h ON h.id = t.household_id
                                 WHERE t.type = 'upkeep'`);
  const lastDone = db.prepare('SELECT MAX(created_at) AS at FROM events WHERE tag_id = ?');
  const wasSent = db.prepare('SELECT 1 FROM reminders_sent WHERE tag_id = ? AND due_key = ?');
  const markSent = db.prepare('INSERT OR IGNORE INTO reminders_sent (tag_id, due_key, sent_at) VALUES (?, ?, ?)');

  /** Send whatever reminders are due now; returns what was sent. */
  async function check() {
    const now = clock();
    const sent = [];
    for (const tag of upkeepTags.all()) {
      const hour = localHour(now, tag.timezone ?? 'UTC');
      if (hour < QUIET_BEFORE || hour >= QUIET_FROM) continue;
      const last = lastDone.get(tag.id).at;
      const status = upkeepStatus(JSON.parse(tag.config), last, now);
      const key = reminderKey(status, now);
      if (!key || wasSent.get(tag.id, key)) continue;
      markSent.run(tag.id, key, now);

      const title = key.startsWith('soon:') ? `${tag.icon} Coming up: ${tag.name}`
        : key.startsWith('late:') ? `${tag.icon} ${tag.name} is overdue`
          : `${tag.icon} Time for: ${tag.name}`;
      const body = status.yearly ? `${key.startsWith('late:') ? 'Was due' : 'Due by'} ${shortDate(status.dueAt)}` : sinceText(last, now);
      await push.notifyAll(tag.household_id, { title, body, tag: `upkeep-${tag.id}`, url: '/#upkeep' })
        .catch((err) => console.warn('reminder failed:', err.message));
      sent.push({ tagId: tag.id, key, title, body });
    }
    return sent;
  }

  return {
    check,
    start(intervalMs = 15 * 60_000) {
      setTimeout(check, 60_000).unref();
      setInterval(check, intervalMs).unref();
    },
  };
}
