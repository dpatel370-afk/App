import { resolve } from 'node:path';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { createLiveHub } from './live.js';
import { createPush } from './push.js';
import { createReceiptReader } from './receipts.js';
import { createReminders } from './reminders.js';

const port = Number(process.env.PORT ?? 3000);
const dataDir = resolve(process.env.DATA_DIR ?? 'data');
const db = openDb(resolve(dataDir, 'taphouse.db'));

const push = createPush({ db, dataDir, subject: process.env.VAPID_SUBJECT ?? 'mailto:admin@example.com' });

const app = createApp({
  db,
  live: createLiveHub(),
  push,
  publicUrl: process.env.PUBLIC_URL,
  dataDir,
  readReceipt: createReceiptReader(),
  // Changes on every deploy, so open apps know to reload.
  version: process.env.RAILWAY_GIT_COMMIT_SHA ?? String(Date.now()),
});

createReminders({ db, push }).start();

app.listen(port, () => console.log(`TapHouse running on http://localhost:${port}`));
