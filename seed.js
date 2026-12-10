// Creates a demo store and two demo employees. Usage: npm run seed -- <lat> <lng>
const db = require('./db');
const { hashPin, rand } = require('./server');

const lat = Number(process.argv[2] ?? 12.9716), lng = Number(process.argv[3] ?? 77.5946);
let store = db.get("SELECT * FROM stores WHERE name = 'Demo Store'");
if (!store) {
  const r = db.run(`INSERT INTO stores (name, address, lat, lng, radius_m, closing_time, require_qr, qr_secret, kiosk_key)
                    VALUES ('Demo Store', 'Demo address', ?, ?, 150, '22:00', 1, ?, ?)`, lat, lng, rand(32), rand(18));
  store = db.get('SELECT * FROM stores WHERE id = ?', r.lastInsertRowid);
}
for (const [code, name, pin] of [['E001', 'Asha Rao', '1234'], ['E002', 'Vikram Shah', '5678']]) {
  if (db.get('SELECT 1 FROM employees WHERE code = ?', code)) continue;
  const { salt, hash } = hashPin(pin);
  const r = db.run('INSERT INTO employees (code, name, pin_salt, pin_hash) VALUES (?,?,?,?)', code, name, salt, hash);
  db.run('INSERT INTO employee_stores (employee_id, store_id) VALUES (?,?)', r.lastInsertRowid, store.id);
}
console.log(`Demo store at ${store.lat}, ${store.lng}`);
console.log('Employees: E001 / PIN 1234, E002 / PIN 5678');
console.log(`QR screen: /kiosk?store=${store.id}&key=${store.kiosk_key}`);
