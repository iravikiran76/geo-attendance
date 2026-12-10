// SQLite storage using Node's built-in driver (no native build needed).
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

// On Railway, store the database on the attached volume so it survives redeploys.
const file = process.env.DB_FILE
  || (process.env.RAILWAY_VOLUME_MOUNT_PATH && path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, 'attendance.db'))
  || path.join(__dirname, 'data', 'attendance.db');
fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stores (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  address       TEXT DEFAULT '',
  lat           REAL NOT NULL,
  lng           REAL NOT NULL,
  radius_m      INTEGER NOT NULL DEFAULT 150,
  closing_time  TEXT DEFAULT '',          -- 'HH:MM' local time; open shifts auto-close here
  require_qr    INTEGER NOT NULL DEFAULT 1,
  allowed_ips   TEXT DEFAULT '',          -- optional: store Wi-Fi public IPs, comma separated, '*' wildcard
  qr_secret     TEXT NOT NULL,
  kiosk_key     TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS employees (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT NOT NULL,
  pin_salt    TEXT NOT NULL,
  pin_hash    TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS employee_stores (
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  store_id    INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  PRIMARY KEY (employee_id, store_id)
);

CREATE TABLE IF NOT EXISTS shifts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id   INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  store_id      INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  check_in_at   TEXT NOT NULL,
  in_lat REAL, in_lng REAL, in_acc REAL, in_dist REAL, in_ip TEXT,
  check_out_at  TEXT,
  out_lat REAL, out_lng REAL, out_acc REAL, out_dist REAL,
  status        TEXT NOT NULL DEFAULT 'open',   -- open | closed | auto_closed | manual
  flags         TEXT NOT NULL DEFAULT '[]',     -- JSON array of strings for the manager
  note          TEXT DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_shifts_in ON shifts(check_in_at);
CREATE INDEX IF NOT EXISTS idx_shifts_open ON shifts(employee_id) WHERE check_out_at IS NULL;

CREATE TABLE IF NOT EXISTS managers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name        TEXT NOT NULL,
  pw_salt     TEXT NOT NULL,
  pw_hash     TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS manager_stores (
  manager_id INTEGER NOT NULL REFERENCES managers(id) ON DELETE CASCADE,
  store_id   INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  PRIMARY KEY (manager_id, store_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token       TEXT PRIMARY KEY,
  role        TEXT NOT NULL,           -- admin | employee
  employee_id INTEGER,
  expires_at  INTEGER NOT NULL
);
`);

// Add columns introduced after the first release, so existing databases keep working.
function addColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addColumn('sessions', 'manager_id', 'manager_id INTEGER');           // NULL for the owner
addColumn('employees', 'consent_at', 'consent_at TEXT');             // when the location notice was accepted
addColumn('employees', 'consent_version', 'consent_version INTEGER NOT NULL DEFAULT 0');

const clean = (p) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));

module.exports = {
  file,
  exec: (sql) => db.exec(sql),
  run: (sql, ...p) => db.prepare(sql).run(...clean(p)),
  get: (sql, ...p) => db.prepare(sql).get(...clean(p)),
  all: (sql, ...p) => db.prepare(sql).all(...clean(p)),
  tx(fn) {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  },
};
