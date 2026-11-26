import webpush from 'web-push';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Web Push delivery. VAPID keys come from env, or are generated once and
 * persisted in the data directory so existing subscriptions stay valid.
 */
export function createPush({ db, dataDir, subject }) {
  let keys = null;
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  } else if (dataDir) {
    const file = join(dataDir, 'vapid.json');
    if (existsSync(file)) {
      keys = JSON.parse(readFileSync(file, 'utf8'));
    } else {
      keys = webpush.generateVAPIDKeys();
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
    }
  }
  if (keys) webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);

  const subsFor = db.prepare(`
    SELECT s.endpoint, s.keys FROM push_subscriptions s
    JOIN members m ON m.id = s.member_id
    WHERE m.household_id = ? AND m.id IS NOT ?`);
  const removeSub = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?');

  return {
    publicKey: keys?.publicKey ?? null,

    /** Notify everyone in the household, e.g. for reminders nobody triggered. */
    notifyAll(householdId, payload) {
      return this.notifyOthers(householdId, null, payload);
    },

    /** Notify everyone in the household except the member who acted. */
    async notifyOthers(householdId, actorId, payload) {
      if (!keys) return;
      const body = JSON.stringify(payload);
      await Promise.all(subsFor.all(householdId, actorId).map(async (row) => {
        try {
          await webpush.sendNotification({ endpoint: row.endpoint, keys: JSON.parse(row.keys) }, body, { TTL: 3600 });
        } catch (err) {
          // 404/410 mean the browser dropped the subscription.
          if (err.statusCode === 404 || err.statusCode === 410) removeSub.run(row.endpoint);
          else console.warn('push failed:', err.statusCode ?? err.message);
        }
      }));
    },
  };
}
