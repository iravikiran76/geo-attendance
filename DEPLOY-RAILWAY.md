# Deploying to Railway (about 10 minutes)

You need a Railway account (https://railway.com). The Hobby plan is about $5/month, and a free trial is available.

## 1. Install the Railway CLI on your computer
- **Mac:** `brew install railway`
- **Windows / Mac / Linux with Node.js installed:** `npm install -g @railway/cli`
- **Mac / Linux without Node.js:** `bash <(curl -fsSL cli.new)`

## 2. Unzip the project and open a terminal in it
```bash
cd geo-attendance
```

## 3. Log in and create the project
```bash
railway login          # opens your browser
railway init           # name it e.g. "attendance"
```

## 4. Upload the code
```bash
railway up
```
This first deploy will **fail on purpose**, because the manager password isn't set yet. That's expected.
If the CLI asks which service to use, pick the one it just created. You can also run `railway service` to link it.

## 5. Add a storage volume (keeps your data safe across deploys)
```bash
railway volume add --mount-path /app/data
```
**Dashboard alternative:** open the project, right-click the service, choose **Attach volume**, and set the mount path to `/app/data`.

> Without a volume, **all attendance data is erased on every redeploy.** Don't skip this.

## 6. Set the variables
```bash
railway variables --set "ADMIN_PASSWORD=pick-a-long-password" --set "TZ=Asia/Kolkata" --set "COMPANY_NAME=Your Company Name"
```
`COMPANY_NAME` appears in the location notice employees accept. Use your own time zone for `TZ` (e.g. `Asia/Dubai`, `Europe/London`, `America/New_York`). It controls store closing times and the times in CSV exports.
**Dashboard alternative:** service → **Variables** → **New Variable**.

## 7. Get your https:// web address
```bash
railway domain
```
**Dashboard alternative:** service → **Settings** → **Networking** → **Generate Domain**.
You'll get something like `https://attendance-production-xxxx.up.railway.app`. You can add your own domain in the same place later.

## 8. Deploy again
```bash
railway up
```
Wait until the deployment shows **Active** (or check with `railway logs`).

## 9. Set it up
1. Open `https://<your-address>/admin` and log in with username **`owner`** and your `ADMIN_PASSWORD`.
2. **Stores → Add store:** search for the store or click it on the map, then set the radius (150 m is a good start) and the closing time.
3. **Employees → Add employee:** give each person a code and PIN, and tick their store(s).
4. Open the store's **QR screen** link on a tablet or old phone at the store. Keep it plugged in, with the screen on.
5. Optional: under **Managers & backups**, add a login for each store manager and tick their store(s).
6. Send employees `https://<your-address>/`. The first time, they'll be asked to accept the location notice. On the phone, use **Add to Home Screen** so it opens like an app.

## Updating later
Change the code, then run `railway up` again. Your data stays on the volume.

## Backups
The app saves a daily copy on the volume (the last 14 days). Once a week or so, log in as owner, go to **Managers & backups**, click **Download a backup now**, and keep the file somewhere else (e.g. Google Drive). You can also turn on Railway's volume backups (service → Volume → Backups).

To restore, upload a backup file to `/app/data/attendance.db` (stop the service first), or ask for help.

## Troubleshooting
- **Deploy fails with "ADMIN_PASSWORD is not set":** do step 6, then redeploy.
- **Employees see "must be opened over https://":** they used `http://`. Send them the `https://` link.
- **"Location permission is blocked":** in the phone's browser site settings, allow Location for your app's address.
