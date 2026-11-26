import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// type: 'list'    -> config { listId, item }                 adds an item to a list
//       'task'    -> config { intervalHours | slots, guardMinutes } logs a completion
//       'status'  -> config { states: [..] }, state = current index
//       'upkeep'  -> config { everyDays, since } | { month, day } occasional or yearly chore
//       'vehicle' -> config { vehicleId }                     opens that car's maintenance log
const TAG_TYPES = ['list', 'task', 'status', 'upkeep', 'vehicle'];

const TAGS_TABLE = (name) => `CREATE TABLE IF NOT EXISTS ${name} (
  id           TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  icon         TEXT NOT NULL,
  type         TEXT NOT NULL CHECK (type IN (${TAG_TYPES.map((t) => `'${t}'`).join(', ')})),
  config       TEXT NOT NULL DEFAULT '{}',
  state        INTEGER NOT NULL DEFAULT 0,
  notify       INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
);`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS households (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  invite_code TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id           TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  color        TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

-- One row per signed-in device/browser, so a person can use several.
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lists (
  id           TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  icon         TEXT NOT NULL DEFAULT '🛒',
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS list_items (
  id         TEXT PRIMARY KEY,
  list_id    TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  text       TEXT NOT NULL,
  added_by   TEXT REFERENCES members(id) ON DELETE SET NULL,
  added_at   INTEGER NOT NULL,
  done_by    TEXT REFERENCES members(id) ON DELETE SET NULL,
  done_at    INTEGER
);

${TAGS_TABLE('tags')}
CREATE TABLE IF NOT EXISTS events (
  id           TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  member_id    TEXT REFERENCES members(id) ON DELETE SET NULL,
  tag_id       TEXT REFERENCES tags(id) ON DELETE SET NULL,
  kind         TEXT NOT NULL,
  message      TEXT NOT NULL,
  meta         TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_household_time ON events(household_id, created_at DESC);
CREATE INDEX IF NOT EXISTS events_tag_time ON events(tag_id, created_at DESC);

CREATE TABLE IF NOT EXISTS vehicles (
  id           TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  icon         TEXT NOT NULL DEFAULT '🚗',
  created_at   INTEGER NOT NULL
);

-- What to keep track of on a car, e.g. oil change every 6000 miles or 6 months.
CREATE TABLE IF NOT EXISTS vehicle_services (
  id           TEXT PRIMARY KEY,
  vehicle_id   TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  every_miles  INTEGER,
  every_months INTEGER,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  id           TEXT PRIMARY KEY,
  household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  vehicle_id   TEXT REFERENCES vehicles(id) ON DELETE SET NULL,
  member_id    TEXT REFERENCES members(id) ON DELETE SET NULL,
  image        TEXT,
  -- reading -> review (needs a person to check it) -> saved; or failed
  status       TEXT NOT NULL,
  reader       TEXT,
  merchant     TEXT,
  purchased_on TEXT,
  total_cents  INTEGER,
  items        TEXT NOT NULL DEFAULT '[]',
  extracted    TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);

-- One visit: services done and/or an odometer reading, maybe with a cost.
CREATE TABLE IF NOT EXISTS vehicle_logs (
  id           TEXT PRIMARY KEY,
  vehicle_id   TEXT NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  member_id    TEXT REFERENCES members(id) ON DELETE SET NULL,
  title        TEXT NOT NULL,
  services     TEXT NOT NULL DEFAULT '[]',
  miles        INTEGER,
  receipt_id   TEXT REFERENCES receipts(id) ON DELETE SET NULL,
  done_at      INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vehicle_logs_vehicle ON vehicle_logs(vehicle_id, done_at DESC);

-- Remembers which upkeep reminders went out, so each is sent once.
CREATE TABLE IF NOT EXISTS reminders_sent (
  tag_id     TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  due_key    TEXT NOT NULL,
  sent_at    INTEGER NOT NULL,
  PRIMARY KEY (tag_id, due_key)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  member_id  TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  keys       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Bring databases created by earlier versions up to date. */
function migrate(db) {
  const householdCols = db.prepare('PRAGMA table_info(households)').all().map((c) => c.name);
  if (!householdCols.includes('timezone')) db.exec('ALTER TABLE households ADD COLUMN timezone TEXT');

  // SQLite can't change a CHECK constraint in place, so rebuild tags when new types are added.
  const tagsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tags'").get().sql;
  if (TAG_TYPES.some((t) => !tagsSql.includes(`'${t}'`))) {
    db.exec('PRAGMA foreign_keys = OFF');
    tx(db, () => {
      db.exec(TAGS_TABLE('tags_new'));
      db.exec(`INSERT INTO tags_new (id, household_id, name, icon, type, config, state, notify, created_at)
               SELECT id, household_id, name, icon, type, config, state, notify, created_at FROM tags`);
      db.exec('DROP TABLE tags');
      db.exec('ALTER TABLE tags_new RENAME TO tags');
    });
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/** Run fn inside a transaction, rolling back if it throws. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
