# Geo Attendance (web app)

Location-verified staff attendance that runs in the phone's browser. There's no Play Store or App Store app.

- **Employee app** (`/`): log in once with an employee code and PIN, then tap **Check in** / **Check out**.
- **Manager dashboard** (`/admin`): see who's in now, view attendance and hours, fix missed punches, export CSV, and manage stores and employees.
  - **Owner** (username `owner`, password `ADMIN_PASSWORD`) sees everything and manages stores, managers and backups.
  - **Store managers** (created by the owner) see attendance, employees and QR screens for their own stores only. Their edits are recorded with their name.
- **Store QR screen** (`/kiosk?...`): a tablet or old phone at each store shows a QR code that changes every 30 seconds.

![Employee](docs/employee-leaving.png) ![Manager](docs/admin-attendance.png)

## How a check-in is verified
1. **QR scan:** the employee scans the store's rotating QR code with the phone camera. A screenshot of the code stops working within about 90 seconds. This can be turned off per store.
2. **GPS:** the phone must be inside the store's radius. Readings with accuracy worse than ±150 m are rejected.
3. **Store Wi-Fi (optional):** the check-in must come from the store's internet IP address.

**Check-out** is always allowed, but it's flagged for the manager when it happens away from the store.

**Automatic check-out:**
- If the page is open while the employee works, they're checked out automatically after 3 minutes outside the zone.
- If they close the page and forget to check out, the shift is closed at the store's closing time (or after 16 h) and flagged as "needs review".

**Location notice:** before their first check-in, each employee must read and accept a short notice explaining what is recorded and when. The Employees screen shows who has accepted.

**Backups:** a copy of the database is saved every day (the last 14 are kept). The owner can download any of them, or a fresh one, under **Managers & backups**.

A browser can't track location after the page is closed. This is the main limitation compared with a native app.

## Run it
Requires Node.js 22.13 or newer.
```bash
npm install
ADMIN_PASSWORD='choose-a-strong-password' npm start
# optional demo data: npm run seed -- <store-lat> <store-lng>
```
Open `http://localhost:3000/admin` and log in with username `owner` and your `ADMIN_PASSWORD`, then:
1. Add a store: search for it or click on the map, and set the radius and closing time.
2. Add employees and assign them to stores.
3. Open the store's **QR screen** link on a tablet at the store.

## Going live
Step-by-step Railway guide: [DEPLOY-RAILWAY.md](DEPLOY-RAILWAY.md).

Phone browsers only allow location access over **https://**. Host it on a server that gives HTTPS and **keeps files on disk** (the database is a SQLite file in `data/`). For example:
- **Render / Railway / Fly.io:** attach a persistent disk/volume mounted at `data/` (or set `DB_FILE`).
- **Any VPS:** run behind Caddy or Nginx with a free Let's Encrypt certificate.

| Env var | Default | Purpose |
|---|---|---|
| `ADMIN_PASSWORD` | `admin123` | Owner password (username `owner`). **Always set this.** |
| `COMPANY_NAME` | `your employer` | Shown in the employee location notice |
| `BACKUP_KEEP_DAYS` | `14` | How many daily backups to keep |
| `PORT` | `3000` | HTTP port |
| `DB_FILE` | `data/attendance.db` | Database location |
| `PUBLIC_URL` | (request host) | Base URL encoded in QR codes, e.g. `https://attendance.example.com` |
| `TRUST_PROXY` | (off) | Set to `1` behind a reverse proxy, so the Wi-Fi IP check and login rate-limit see real IPs |
| `MAX_ACCURACY_M` | `150` | Reject check-ins with worse GPS accuracy |
| `MAX_SHIFT_HOURS` | `16` | Auto-close open shifts after this long |

Set the `TZ` environment variable (e.g. `TZ=Asia/Kolkata`) so closing times and CSV times use your local time.

Daily backups are written to `data/backups/`. Download one regularly from the dashboard and keep it off the server too.
