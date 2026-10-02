import { resolve } from 'node:path';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { createLiveHub } from './live.js';
import { createPush } from './push.js';

const port = Number(process.env.PORT ?? 3000);
const dataDir = resolve(process.env.DATA_DIR ?? 'data');
const db = openDb(resolve(dataDir, 'taphouse.db'));

const app = createApp({
  db,
  live: createLiveHub(),
  push: createPush({ db, dataDir, subject: process.env.VAPID_SUBJECT ?? 'mailto:admin@example.com' }),
  publicUrl: process.env.PUBLIC_URL,
});

app.listen(port, () => console.log(`TapHouse running on http://localhost:${port}`));
