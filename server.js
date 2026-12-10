const express = require('express');
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');
const db = require('./db');

// ---------- Config ----------
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const MAX_ACCURACY_M = Number(process.env.MAX_ACCURACY_M) || 150; // reject check-ins with worse GPS accuracy
const MAX_SHIFT_HOURS = Number(process.env.MAX_SHIFT_HOURS) || 16;
const QR_WINDOW_S = 30;   // QR code changes every 30 s
const QR_GRACE_WINDOWS = 2; // a scanned code stays valid for up to ~90 s
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const COMPANY_NAME = process.env.COMPANY_NAME || 'your employer';
const CONSENT_VERSION = 1; // bump when the location notice text changes, so everyone accepts it again
const BACKUP_KEEP_DAYS = Number(process.env.BACKUP_KEEP_DAYS) || 14;
const fs = require('fs');

const app = express();
// Behind Railway's (or any) reverse proxy, trust one hop so req.ip / req.secure are correct.
const TRUST_PROXY = process.env.TRUST_PROXY || (process.env.RAILWAY_ENVIRONMENT ? '1' : '');
if (TRUST_PROXY) app.set('trust proxy', TRUST_PROXY === '1' ? 1 : TRUST_PROXY);
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules', 'leaflet', 'dist')));

// ---------- Helpers ----------
const nowIso = () => new Date().toISOString();
const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');
const fail = (res, status, error) => res.status(status).json({ error });

function hashPin(pin, salt = rand(12)) {
  return { salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') };
}
function checkPin(pin, salt, hash) {
  const h = crypto.scryptSync(String(pin), salt, 32);
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}

function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Allow some GPS error, but never more than half the radius.
function evaluateLocation(store, lat, lng, acc) {
  lat = Number(lat); lng = Number(lng); acc = Number(acc);
  if (![lat, lng, acc].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { ok: false, error: 'Location missing. Allow location access and try again.' };
  }
  const distance = distanceM(store.lat, store.lng, lat, lng);
  const tolerance = Math.min(acc, store.radius_m * 0.5);
  return { ok: true, lat, lng, acc, distance, inside: distance <= store.radius_m + tolerance };
}

function qrToken(secret, window) {
  return crypto.createHmac('sha256', secret).update(String(window)).digest('base64url').slice(0, 12);
}
function qrValid(store, token) {
  if (!token || typeof token !== 'string') return false;
  const w = Math.floor(Date.now() / 1000 / QR_WINDOW_S);
  for (let i = 0; i <= QR_GRACE_WINDOWS; i++) {
    const expected = qrToken(store.qr_secret, w - i);
    if (token.length === expected.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return true;
  }
  return false;
}

function clientIp(req) {
  return String(req.ip || '').replace(/^::ffff:/, '');
}
function ipAllowed(store, ip) {
  const rules = String(store.allowed_ips || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!rules.length) return true;
  return rules.some((r) => (r.endsWith('*') ? ip.startsWith(r.slice(0, -1)) : ip === r));
}

const parseFlags = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };
const addFlag = (s, f) => JSON.stringify([...parseFlags(s), f]);

function shiftHours(s) {
  if (!s.check_out_at) return null;
  return Math.max(0, (new Date(s.check_out_at) - new Date(s.check_in_at)) / 3600000);
}

function pad(n) { return String(n).padStart(2, '0'); }
function fmtLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function publicStore(s) {
  return { id: s.id, name: s.name, address: s.address, lat: s.lat, lng: s.lng, radius_m: s.radius_m, require_qr: !!s.require_qr, closing_time: s.closing_time };
}

// ---------- Sessions ----------
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookieName(role) { return role === 'admin' ? 'asid' : 'esid'; }
function startSession(req, res, role, { employeeId = null, managerId = null } = {}) {
  const token = rand(32);
  const maxAge = role === 'admin' ? 12 * 3600 : 60 * 24 * 3600;
  db.run('INSERT INTO sessions(token, role, employee_id, manager_id, expires_at) VALUES (?,?,?,?,?)', token, role, employeeId, managerId, Date.now() + maxAge * 1000);
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookieName(role)}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}
function getSession(req, role) {
  const token = parseCookies(req)[cookieName(role)];
  if (!token) return null;
  const s = db.get('SELECT * FROM sessions WHERE token = ? AND role = ?', token, role);
  if (!s || s.expires_at < Date.now()) return null;
  return s;
}
function endSession(req, res, role) {
  const token = parseCookies(req)[cookieName(role)];
  if (token) db.run('DELETE FROM sessions WHERE token = ?', token);
  res.setHeader('Set-Cookie', `${cookieName(role)}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function requireEmployee(req, res, next) {
  const s = getSession(req, 'employee');
  if (!s) return fail(res, 401, 'Please log in.');
  const emp = db.get('SELECT * FROM employees WHERE id = ? AND active = 1', s.employee_id);
  if (!emp) return fail(res, 401, 'Account disabled. Contact your manager.');
  req.employee = emp;
  next();
}
// Owner (ADMIN_PASSWORD) sees everything: req.scope = null.
// A store manager only sees their own stores: req.scope = [storeIds].
function requireAdmin(req, res, next) {
  const s = getSession(req, 'admin');
  if (!s) return fail(res, 401, 'Please log in.');
  if (s.manager_id == null) {
    req.actor = { role: 'owner', name: 'Owner' };
    req.scope = null;
  } else {
    const m = db.get('SELECT * FROM managers WHERE id = ? AND active = 1', s.manager_id);
    if (!m) return fail(res, 401, 'Account disabled.');
    req.actor = { role: 'manager', name: m.name, id: m.id };
    req.scope = db.all('SELECT store_id FROM manager_stores WHERE manager_id = ?', m.id).map((r) => r.store_id);
  }
  next();
}
function ownerOnly(req, res, next) {
  if (req.scope !== null) return fail(res, 403, 'Only the owner can do this.');
  next();
}
const inScope = (req, storeId) => req.scope === null || req.scope.includes(Number(storeId));
// SQL fragment limiting a store_id column to the caller's stores.
function scopeSql(req, column) {
  if (req.scope === null) return { sql: '', params: [] };
  if (!req.scope.length) return { sql: ' AND 0', params: [] };
  return { sql: ` AND ${column} IN (${req.scope.map(() => '?').join(',')})`, params: req.scope };
}

// Simple brute-force protection for logins.
const attempts = new Map();
function loginLimited(key) {
  const a = attempts.get(key);
  return a && a.count >= 8 && a.until > Date.now();
}
function loginFailed(key) {
  const a = attempts.get(key) || { count: 0, until: 0 };
  if (a.until < Date.now()) a.count = 0;
  a.count += 1; a.until = Date.now() + 10 * 60 * 1000;
  attempts.set(key, a);
}

// ---------- Employee API ----------
app.post('/api/login', (req, res) => {
  const { code, pin } = req.body || {};
  const key = 'e:' + clientIp(req);
  if (loginLimited(key)) return fail(res, 429, 'Too many attempts. Try again in 10 minutes.');
  const emp = code && db.get('SELECT * FROM employees WHERE code = ? AND active = 1', String(code).trim());
  if (!emp || !pin || !checkPin(pin, emp.pin_salt, emp.pin_hash)) {
    loginFailed(key);
    return fail(res, 401, 'Wrong employee code or PIN.');
  }
  attempts.delete(key);
  startSession(req, res, 'employee', { employeeId: emp.id });
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => { endSession(req, res, 'employee'); res.json({ ok: true }); });

function openShiftFor(employeeId) {
  return db.get(`SELECT s.*, st.name AS store_name FROM shifts s JOIN stores st ON st.id = s.store_id
                 WHERE s.employee_id = ? AND s.check_out_at IS NULL`, employeeId);
}

app.get('/api/me', requireEmployee, (req, res) => {
  const e = req.employee;
  const stores = db.all(`SELECT st.* FROM stores st JOIN employee_stores es ON es.store_id = st.id
                         WHERE es.employee_id = ? AND st.active = 1 ORDER BY st.name`, e.id).map(publicStore);
  const recent = db.all(`SELECT s.id, s.check_in_at, s.check_out_at, s.status, st.name AS store_name
                         FROM shifts s JOIN stores st ON st.id = s.store_id
                         WHERE s.employee_id = ? ORDER BY s.check_in_at DESC LIMIT 14`, e.id)
    .map((s) => ({ ...s, hours: shiftHours(s) }));
  const open = openShiftFor(e.id);
  res.json({
    employee: { id: e.id, name: e.name, code: e.code },
    needsConsent: e.consent_version < CONSENT_VERSION,
    companyName: COMPANY_NAME,
    stores,
    openShift: open ? { id: open.id, store_id: open.store_id, store_name: open.store_name, check_in_at: open.check_in_at } : null,
    recent,
    serverTime: nowIso(),
  });
});

app.post('/api/consent', requireEmployee, (req, res) => {
  if (!(req.body || {}).accept) return fail(res, 400, 'Please accept the notice to continue.');
  db.run('UPDATE employees SET consent_at = ?, consent_version = ? WHERE id = ?', nowIso(), CONSENT_VERSION, req.employee.id);
  res.json({ ok: true });
});

app.post('/api/checkin', requireEmployee, (req, res) => {
  const e = req.employee;
  if (e.consent_version < CONSENT_VERSION) return fail(res, 403, 'Please read and accept the location notice first.');
  const { storeId, lat, lng, accuracy, qrToken: token } = req.body || {};
  const store = db.get('SELECT * FROM stores WHERE id = ? AND active = 1', Number(storeId));
  if (!store) return fail(res, 404, 'Store not found.');
  if (!db.get('SELECT 1 FROM employee_stores WHERE employee_id = ? AND store_id = ?', e.id, store.id)) {
    return fail(res, 403, `You are not assigned to ${store.name}. Ask your manager to add you.`);
  }
  const open = openShiftFor(e.id);
  if (open) return fail(res, 409, `You are already checked in at ${open.store_name}.`);

  const ip = clientIp(req);
  if (!ipAllowed(store, ip)) return fail(res, 403, `Connect to the ${store.name} Wi-Fi to check in.`);
  if (store.require_qr && !qrValid(store, token)) {
    return fail(res, 400, 'Scan the QR code shown at the store to check in (it changes every 30 seconds).');
  }
  const loc = evaluateLocation(store, lat, lng, accuracy);
  if (!loc.ok) return fail(res, 400, loc.error);
  if (loc.acc > MAX_ACCURACY_M) {
    return fail(res, 400, `Your location is too imprecise (±${Math.round(loc.acc)} m). Turn on precise location / Wi-Fi and try again.`);
  }
  if (!loc.inside) {
    return fail(res, 403, `You appear to be ${Math.round(loc.distance)} m from ${store.name}. You must be at the store to check in.`);
  }

  const r = db.run(`INSERT INTO shifts (employee_id, store_id, check_in_at, in_lat, in_lng, in_acc, in_dist, in_ip, status)
                    VALUES (?,?,?,?,?,?,?,?, 'open')`, e.id, store.id, nowIso(), loc.lat, loc.lng, loc.acc, loc.distance, ip);
  res.json({ ok: true, shiftId: Number(r.lastInsertRowid), message: `Checked in at ${store.name}.` });
});

// Check-out is always allowed (so nobody gets stuck), but anything unusual is flagged for the manager.
app.post('/api/checkout', requireEmployee, (req, res) => {
  const e = req.employee;
  const { lat, lng, accuracy, leftArea } = req.body || {};
  const shift = openShiftFor(e.id);
  if (!shift) return fail(res, 409, 'You are not checked in.');
  const store = db.get('SELECT * FROM stores WHERE id = ?', shift.store_id);

  let flags = shift.flags;
  const loc = evaluateLocation(store, lat, lng, accuracy);
  if (!loc.ok) {
    flags = addFlag(flags, 'Checked out without location');
  } else if (leftArea) {
    if (loc.inside) return fail(res, 400, 'You are still inside the store area.');
    flags = addFlag(flags, 'Auto check-out: left store area (app was open)');
  } else if (!loc.inside) {
    flags = addFlag(flags, `Checked out away from store (${Math.round(loc.distance)} m)`);
  } else if (loc.acc > MAX_ACCURACY_M) {
    flags = addFlag(flags, `Imprecise check-out location (±${Math.round(loc.acc)} m)`);
  }

  db.run(`UPDATE shifts SET check_out_at = ?, out_lat = ?, out_lng = ?, out_acc = ?, out_dist = ?, status = 'closed', flags = ?
          WHERE id = ? AND check_out_at IS NULL`,
    nowIso(), loc.ok ? loc.lat : null, loc.ok ? loc.lng : null, loc.ok ? loc.acc : null, loc.ok ? loc.distance : null, flags, shift.id);
  res.json({ ok: true, message: `Checked out of ${store.name}.` });
});

// ---------- Kiosk (QR screen at the store) ----------
app.get('/api/kiosk/qr', async (req, res) => {
  const store = db.get('SELECT * FROM stores WHERE id = ? AND active = 1', Number(req.query.store));
  if (!store || !req.query.key || req.query.key !== store.kiosk_key) return fail(res, 403, 'Invalid kiosk link.');
  const nowS = Date.now() / 1000;
  const w = Math.floor(nowS / QR_WINDOW_S);
  const base = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const url = `${base}/?s=${store.id}&t=${qrToken(store.qr_secret, w)}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.set('Cache-Control', 'no-store');
  res.json({ storeName: store.name, svg, secondsLeft: Math.ceil((w + 1) * QR_WINDOW_S - nowS) });
});

// ---------- Admin API ----------
app.post('/api/admin/login', (req, res) => {
  const key = 'a:' + clientIp(req);
  if (loginLimited(key)) return fail(res, 429, 'Too many attempts. Try again in 10 minutes.');
  const username = String((req.body || {}).username || '').trim();
  const pw = String((req.body || {}).password || '');
  if (username.toLowerCase() === 'owner') {
    const ok = pw.length === ADMIN_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(ADMIN_PASSWORD));
    if (!ok) { loginFailed(key); return fail(res, 401, 'Wrong username or password.'); }
    attempts.delete(key);
    startSession(req, res, 'admin');
    return res.json({ ok: true });
  }
  const m = username && db.get('SELECT * FROM managers WHERE username = ? AND active = 1', username);
  if (!m || !pw || !checkPin(pw, m.pw_salt, m.pw_hash)) { loginFailed(key); return fail(res, 401, 'Wrong username or password.'); }
  attempts.delete(key);
  startSession(req, res, 'admin', { managerId: m.id });
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => { endSession(req, res, 'admin'); res.json({ ok: true }); });

const admin = express.Router();
admin.use(requireAdmin);

admin.get('/me', (req, res) => res.json({ ok: true, ip: clientIp(req), role: req.actor.role, name: req.actor.name, store_ids: req.scope }));

// Stores
function storeInput(b) {
  const lat = Number(b.lat), lng = Number(b.lng), radius = Math.round(Number(b.radius_m));
  if (!String(b.name || '').trim()) return { error: 'Store name is required.' };
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return { error: 'Set the store location on the map.' };
  if (!(radius >= 30 && radius <= 2000)) return { error: 'Radius must be between 30 and 2000 metres.' };
  const closing = String(b.closing_time || '').trim();
  if (closing && !/^([01]\d|2[0-3]):[0-5]\d$/.test(closing)) return { error: 'Closing time must be HH:MM.' };
  return {
    name: String(b.name).trim(), address: String(b.address || '').trim(), lat, lng, radius_m: radius,
    closing_time: closing, require_qr: b.require_qr ? 1 : 0, allowed_ips: String(b.allowed_ips || '').trim(),
    active: b.active === false ? 0 : 1,
  };
}
function adminStore(s) {
  return { ...publicStore(s), allowed_ips: s.allowed_ips, active: !!s.active, kiosk_path: `/kiosk?store=${s.id}&key=${s.kiosk_key}` };
}

admin.get('/stores', (req, res) => {
  res.json(db.all('SELECT * FROM stores ORDER BY active DESC, name').filter((s) => inScope(req, s.id)).map(adminStore));
});
admin.post('/stores', ownerOnly, (req, res) => {
  const v = storeInput(req.body || {});
  if (v.error) return fail(res, 400, v.error);
  const r = db.run(`INSERT INTO stores (name, address, lat, lng, radius_m, closing_time, require_qr, allowed_ips, active, qr_secret, kiosk_key)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, v.name, v.address, v.lat, v.lng, v.radius_m, v.closing_time, v.require_qr, v.allowed_ips, v.active, rand(32), rand(18));
  res.json(adminStore(db.get('SELECT * FROM stores WHERE id = ?', r.lastInsertRowid)));
});
admin.put('/stores/:id', ownerOnly, (req, res) => {
  const v = storeInput(req.body || {});
  if (v.error) return fail(res, 400, v.error);
  const r = db.run(`UPDATE stores SET name=?, address=?, lat=?, lng=?, radius_m=?, closing_time=?, require_qr=?, allowed_ips=?, active=? WHERE id=?`,
    v.name, v.address, v.lat, v.lng, v.radius_m, v.closing_time, v.require_qr, v.allowed_ips, v.active, Number(req.params.id));
  if (!r.changes) return fail(res, 404, 'Store not found.');
  res.json(adminStore(db.get('SELECT * FROM stores WHERE id = ?', Number(req.params.id))));
});
admin.post('/stores/:id/new-kiosk-link', ownerOnly, (req, res) => {
  const r = db.run('UPDATE stores SET kiosk_key = ?, qr_secret = ? WHERE id = ?', rand(18), rand(32), Number(req.params.id));
  if (!r.changes) return fail(res, 404, 'Store not found.');
  res.json(adminStore(db.get('SELECT * FROM stores WHERE id = ?', Number(req.params.id))));
});

// Employees
function employeeOut(e) {
  const storeIds = db.all('SELECT store_id FROM employee_stores WHERE employee_id = ?', e.id).map((r) => r.store_id);
  return { id: e.id, code: e.code, name: e.name, active: !!e.active, store_ids: storeIds,
    consent_at: e.consent_version >= CONSENT_VERSION ? e.consent_at : null };
}
// Managers can only change assignments for their own stores; other stores' assignments are kept.
function setEmployeeStores(req, id, storeIds) {
  const wanted = new Set((storeIds || []).map(Number).filter((sid) => inScope(req, sid)));
  const current = db.all('SELECT store_id FROM employee_stores WHERE employee_id = ?', id).map((r) => r.store_id);
  for (const sid of current) {
    if (inScope(req, sid) && !wanted.has(sid)) db.run('DELETE FROM employee_stores WHERE employee_id = ? AND store_id = ?', id, sid);
  }
  for (const sid of wanted) {
    if (!current.includes(sid) && db.get('SELECT 1 FROM stores WHERE id = ?', sid)) db.run('INSERT INTO employee_stores (employee_id, store_id) VALUES (?,?)', id, sid);
  }
}
function employeeInScope(req, id) {
  if (req.scope === null) return true;
  const sc = scopeSql(req, 'store_id');
  return !!db.get(`SELECT 1 FROM employee_stores WHERE employee_id = ?${sc.sql}`, id, ...sc.params);
}
const validPin = (p) => /^\d{4,8}$/.test(String(p || ''));

admin.get('/employees', (req, res) => {
  res.json(db.all('SELECT * FROM employees ORDER BY active DESC, name').filter((e) => employeeInScope(req, e.id)).map(employeeOut));
});
admin.post('/employees', (req, res) => {
  const b = req.body || {};
  const code = String(b.code || '').trim(), name = String(b.name || '').trim();
  if (!code || !name) return fail(res, 400, 'Employee code and name are required.');
  if (!validPin(b.pin)) return fail(res, 400, 'PIN must be 4–8 digits.');
  if (db.get('SELECT 1 FROM employees WHERE code = ?', code)) return fail(res, 409, 'That employee code is already used.');
  if (req.scope !== null && !(b.store_ids || []).some((sid) => inScope(req, sid))) return fail(res, 400, 'Choose at least one of your stores.');
  const { salt, hash } = hashPin(b.pin);
  const id = db.tx(() => {
    const r = db.run('INSERT INTO employees (code, name, pin_salt, pin_hash) VALUES (?,?,?,?)', code, name, salt, hash);
    setEmployeeStores(req, r.lastInsertRowid, b.store_ids);
    return r.lastInsertRowid;
  });
  res.json(employeeOut(db.get('SELECT * FROM employees WHERE id = ?', id)));
});
admin.put('/employees/:id', (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  const e = db.get('SELECT * FROM employees WHERE id = ?', id);
  if (!e || !employeeInScope(req, id)) return fail(res, 404, 'Employee not found.');
  const name = String(b.name || e.name).trim();
  if (b.pin && !validPin(b.pin)) return fail(res, 400, 'PIN must be 4–8 digits.');
  db.tx(() => {
    db.run('UPDATE employees SET name = ?, active = ? WHERE id = ?', name, b.active === false ? 0 : 1, id);
    if (b.pin) {
      const { salt, hash } = hashPin(b.pin);
      db.run('UPDATE employees SET pin_salt = ?, pin_hash = ? WHERE id = ?', salt, hash, id);
      db.run("DELETE FROM sessions WHERE role = 'employee' AND employee_id = ?", id);
    }
    if (b.active === false) db.run("DELETE FROM sessions WHERE role = 'employee' AND employee_id = ?", id);
    if (Array.isArray(b.store_ids)) setEmployeeStores(req, id, b.store_ids);
  });
  res.json(employeeOut(db.get('SELECT * FROM employees WHERE id = ?', id)));
});

// Attendance
function dayStartIso(ymd, addDays = 0) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return null;
  const d = new Date(`${ymd}T00:00:00`);
  d.setDate(d.getDate() + addDays);
  return d.toISOString();
}
function queryShifts(req) {
  const q = req.query;
  const where = [], p = [];
  if (req.scope !== null) {
    where.push(req.scope.length ? `s.store_id IN (${req.scope.map(() => '?').join(',')})` : '0');
    p.push(...req.scope);
  }
  const from = dayStartIso(q.from), to = dayStartIso(q.to, 1);
  if (from) { where.push('s.check_in_at >= ?'); p.push(from); }
  if (to) { where.push('s.check_in_at < ?'); p.push(to); }
  if (q.store) { where.push('s.store_id = ?'); p.push(Number(q.store)); }
  if (q.employee) { where.push('s.employee_id = ?'); p.push(Number(q.employee)); }
  if (q.flagged === '1') where.push("s.flags <> '[]'");
  return db.all(`SELECT s.*, e.name AS employee_name, e.code AS employee_code, st.name AS store_name
                 FROM shifts s JOIN employees e ON e.id = s.employee_id JOIN stores st ON st.id = s.store_id
                 ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY s.check_in_at DESC LIMIT 5000`, ...p)
    .map((s) => ({ ...s, flags: parseFlags(s.flags), hours: shiftHours(s) }));
}

admin.get('/live', (req, res) => {
  const sc = scopeSql(req, 's.store_id');
  res.json(db.all(`SELECT s.id, s.check_in_at, s.in_dist, e.name AS employee_name, e.code AS employee_code, st.name AS store_name
                   FROM shifts s JOIN employees e ON e.id = s.employee_id JOIN stores st ON st.id = s.store_id
                   WHERE s.check_out_at IS NULL${sc.sql} ORDER BY st.name, s.check_in_at`, ...sc.params));
});

admin.get('/shifts', (req, res) => res.json(queryShifts(req)));

admin.get('/shifts.csv', (req, res) => {
  const rows = queryShifts(req);
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const header = ['Employee code', 'Employee', 'Store', 'Check in', 'Check out', 'Hours', 'Status', 'Check-in distance (m)', 'Check-out distance (m)', 'Flags', 'Note'];
  const lines = rows.map((s) => [
    s.employee_code, s.employee_name, s.store_name, fmtLocal(s.check_in_at), fmtLocal(s.check_out_at),
    s.hours == null ? '' : s.hours.toFixed(2), s.status,
    s.in_dist == null ? '' : Math.round(s.in_dist), s.out_dist == null ? '' : Math.round(s.out_dist),
    s.flags.join('; '), s.note,
  ].map(esc).join(','));
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="attendance-${req.query.from || 'all'}-to-${req.query.to || 'all'}.csv"`);
  res.send('﻿' + [header.join(','), ...lines].join('\r\n'));
});

function validIsoOrNull(v) {
  if (v === null || v === '' || v === undefined) return null;
  const d = new Date(v);
  return isNaN(d) ? undefined : d.toISOString();
}

admin.post('/shifts', (req, res) => {
  const b = req.body || {};
  const cin = validIsoOrNull(b.check_in_at), cout = validIsoOrNull(b.check_out_at);
  if (!cin || cout === undefined) return fail(res, 400, 'Valid check-in time is required.');
  if (cout && cout <= cin) return fail(res, 400, 'Check-out must be after check-in.');
  if (!db.get('SELECT 1 FROM employees WHERE id = ?', Number(b.employee_id))) return fail(res, 400, 'Choose an employee.');
  if (!db.get('SELECT 1 FROM stores WHERE id = ?', Number(b.store_id)) || !inScope(req, b.store_id)) return fail(res, 400, 'Choose a store.');
  if (!cout && openShiftFor(Number(b.employee_id))) return fail(res, 409, 'This employee already has an open shift.');
  const r = db.run(`INSERT INTO shifts (employee_id, store_id, check_in_at, check_out_at, status, flags, note) VALUES (?,?,?,?,?,?,?)`,
    Number(b.employee_id), Number(b.store_id), cin, cout, cout ? 'manual' : 'open', JSON.stringify([`Added manually by ${req.actor.name}`]), String(b.note || ''));
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});

admin.put('/shifts/:id', (req, res) => {
  const s = db.get('SELECT * FROM shifts WHERE id = ?', Number(req.params.id));
  if (!s || !inScope(req, s.store_id)) return fail(res, 404, 'Shift not found.');
  const b = req.body || {};
  const cin = validIsoOrNull(b.check_in_at), cout = validIsoOrNull(b.check_out_at);
  if (!cin || cout === undefined) return fail(res, 400, 'Valid check-in time is required.');
  if (cout && cout <= cin) return fail(res, 400, 'Check-out must be after check-in.');
  const changedTimes = cin !== s.check_in_at || cout !== s.check_out_at;
  let flags = s.flags;
  const editFlag = `Times edited by ${req.actor.name}`;
  if (changedTimes && !parseFlags(flags).includes(editFlag)) flags = addFlag(flags, editFlag);
  const status = !cout ? 'open' : changedTimes ? 'manual' : s.status;
  db.run('UPDATE shifts SET check_in_at = ?, check_out_at = ?, note = ?, flags = ?, status = ? WHERE id = ?',
    cin, cout, String(b.note ?? s.note ?? ''), flags, status, s.id);
  res.json({ ok: true });
});

admin.delete('/shifts/:id', (req, res) => {
  const s = db.get('SELECT store_id FROM shifts WHERE id = ?', Number(req.params.id));
  if (!s || !inScope(req, s.store_id)) return fail(res, 404, 'Shift not found.');
  db.run('DELETE FROM shifts WHERE id = ?', Number(req.params.id));
  res.json({ ok: true });
});

// Store managers (owner only)
function managerOut(m) {
  const storeIds = db.all('SELECT store_id FROM manager_stores WHERE manager_id = ?', m.id).map((r) => r.store_id);
  return { id: m.id, username: m.username, name: m.name, active: !!m.active, store_ids: storeIds };
}
function setManagerStores(id, storeIds) {
  db.run('DELETE FROM manager_stores WHERE manager_id = ?', id);
  for (const sid of [...new Set((storeIds || []).map(Number))]) {
    if (db.get('SELECT 1 FROM stores WHERE id = ?', sid)) db.run('INSERT INTO manager_stores (manager_id, store_id) VALUES (?,?)', id, sid);
  }
}
const validPassword = (p) => String(p || '').length >= 8;

admin.get('/managers', ownerOnly, (req, res) => {
  res.json(db.all('SELECT * FROM managers ORDER BY active DESC, name').map(managerOut));
});
admin.post('/managers', ownerOnly, (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim(), name = String(b.name || '').trim();
  if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) return fail(res, 400, 'Username: 3–40 letters, numbers, dots, dashes or underscores.');
  if (username.toLowerCase() === 'owner') return fail(res, 400, 'That username is reserved.');
  if (!name) return fail(res, 400, 'Name is required.');
  if (!validPassword(b.password)) return fail(res, 400, 'Password must be at least 8 characters.');
  if (db.get('SELECT 1 FROM managers WHERE username = ?', username)) return fail(res, 409, 'That username is already used.');
  const { salt, hash } = hashPin(b.password);
  const id = db.tx(() => {
    const r = db.run('INSERT INTO managers (username, name, pw_salt, pw_hash) VALUES (?,?,?,?)', username, name, salt, hash);
    setManagerStores(r.lastInsertRowid, b.store_ids);
    return r.lastInsertRowid;
  });
  res.json(managerOut(db.get('SELECT * FROM managers WHERE id = ?', id)));
});
admin.put('/managers/:id', ownerOnly, (req, res) => {
  const id = Number(req.params.id), b = req.body || {};
  const m = db.get('SELECT * FROM managers WHERE id = ?', id);
  if (!m) return fail(res, 404, 'Manager not found.');
  if (b.password && !validPassword(b.password)) return fail(res, 400, 'Password must be at least 8 characters.');
  db.tx(() => {
    db.run('UPDATE managers SET name = ?, active = ? WHERE id = ?', String(b.name || m.name).trim(), b.active === false ? 0 : 1, id);
    if (b.password) {
      const { salt, hash } = hashPin(b.password);
      db.run('UPDATE managers SET pw_salt = ?, pw_hash = ? WHERE id = ?', salt, hash, id);
    }
    if (b.password || b.active === false) db.run("DELETE FROM sessions WHERE role = 'admin' AND manager_id = ?", id);
    if (Array.isArray(b.store_ids)) setManagerStores(id, b.store_ids);
  });
  res.json(managerOut(db.get('SELECT * FROM managers WHERE id = ?', id)));
});

// Backups (owner only)
admin.get('/backups', ownerOnly, (req, res) => {
  res.json({ keepDays: BACKUP_KEEP_DAYS, folder: BACKUP_DIR, files: listBackups() });
});
admin.get('/backups/:name', ownerOnly, (req, res) => {
  const name = req.params.name;
  if (!BACKUP_NAME.test(name) || !fs.existsSync(path.join(BACKUP_DIR, name))) return fail(res, 404, 'Backup not found.');
  res.download(path.join(BACKUP_DIR, name));
});
admin.get('/backup-now', ownerOnly, (req, res, next) => {
  const tmp = path.join(BACKUP_DIR, `download-${Date.now()}.db`);
  try { snapshotTo(tmp); } catch (e) { return next(e); }
  res.download(tmp, `attendance-${fmtLocal(nowIso()).replace(/[ :]/g, '-')}.db`, () => fs.rm(tmp, { force: true }, () => {}));
});

app.use('/api/admin', admin);

// Pretty routes
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/kiosk', (req, res) => res.sendFile(path.join(__dirname, 'public', 'kiosk.html')));

app.use((err, req, res, next) => {
  console.error(err);
  fail(res, 500, 'Something went wrong. Please try again.');
});

// ---------- Auto-close forgotten shifts ----------
// An open shift is closed at the store's closing time (or after MAX_SHIFT_HOURS) and flagged.
function autoCloseShifts() {
  const open = db.all(`SELECT s.id, s.check_in_at, s.flags, st.closing_time FROM shifts s
                       JOIN stores st ON st.id = s.store_id WHERE s.check_out_at IS NULL`);
  for (const s of open) {
    const cin = new Date(s.check_in_at);
    const maxEnd = new Date(cin.getTime() + MAX_SHIFT_HOURS * 3600000);
    let cutoff = maxEnd, reason = `No check-out — auto-closed after ${MAX_SHIFT_HOURS} h`;
    if (s.closing_time) {
      const [h, m] = s.closing_time.split(':').map(Number);
      const c = new Date(cin); c.setHours(h, m, 0, 0);
      if (c <= cin) c.setDate(c.getDate() + 1);
      if (c < maxEnd) { cutoff = c; reason = `No check-out — auto-closed at store closing time (${s.closing_time})`; }
    }
    if (Date.now() >= cutoff.getTime()) {
      db.run(`UPDATE shifts SET check_out_at = ?, status = 'auto_closed', flags = ? WHERE id = ? AND check_out_at IS NULL`,
        cutoff.toISOString(), addFlag(s.flags, reason), s.id);
    }
  }
  db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
}

// ---------- Daily backups ----------
// A consistent copy of the database is written next to it (on the Railway volume) once a day,
// and the newest BACKUP_KEEP_DAYS copies are kept. The owner can download them from the dashboard.
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(db.file), 'backups');
const BACKUP_NAME = /^attendance-\d{4}-\d{2}-\d{2}\.db$/;
function snapshotTo(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}
function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR).filter((n) => BACKUP_NAME.test(n)).sort().reverse()
    .map((n) => { const st = fs.statSync(path.join(BACKUP_DIR, n)); return { name: n, size: st.size, created_at: st.mtime.toISOString() }; });
}
function runDailyBackup() {
  try {
    const name = `attendance-${fmtLocal(nowIso()).slice(0, 10)}.db`;
    if (!fs.existsSync(path.join(BACKUP_DIR, name))) {
      snapshotTo(path.join(BACKUP_DIR, name));
      console.log(`Backup written: ${name}`);
    }
    for (const old of listBackups().slice(BACKUP_KEEP_DAYS)) fs.rmSync(path.join(BACKUP_DIR, old.name), { force: true });
  } catch (e) {
    console.error('Backup failed:', e.message);
  }
}

if (require.main === module) {
  if (!process.env.ADMIN_PASSWORD && process.env.RAILWAY_ENVIRONMENT) {
    console.error('ADMIN_PASSWORD is not set. Add it in Railway → Variables, then redeploy.');
    process.exit(1);
  }
  if (!process.env.ADMIN_PASSWORD) console.warn('⚠  ADMIN_PASSWORD not set — using default "admin123". Set it before going live.');
  autoCloseShifts();
  setInterval(autoCloseShifts, 60 * 1000);
  runDailyBackup();
  setInterval(runDailyBackup, 60 * 60 * 1000);
  app.listen(PORT, () => {
    console.log(`Geo attendance running on http://localhost:${PORT}`);
    console.log(`  Employee app:  http://localhost:${PORT}/`);
    console.log(`  Manager panel: http://localhost:${PORT}/admin`);
  });
}

module.exports = { app, autoCloseShifts, runDailyBackup, listBackups, qrToken, hashPin, rand };
