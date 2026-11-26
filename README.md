# TapHouse

Shared household tasks and lists that you trigger by tapping NFC tags.

Stick cheap NFC stickers around the house. Tapping one with your phone records something
for the whole household, and everyone else sees it straight away:

| Tag on…            | Tag type          | What a tap does                                                         |
| ------------------ | ----------------- | ----------------------------------------------------------------------- |
| the fridge         | **Add to a list** | Adds “Milk” to Groceries. It won't add a duplicate if it's already there. |
| the dog's pill box | **Log a task**    | Logs “Dog meds” and pings your partner. If they already did it in the last 2 hours, you get a warning before it's logged again. |
| the washing machine | **Cycle a status** | Moves Laundry through Washing → In the dryer → Ready to fold → Put away |

The app also has a home board (what's due or overdue, current statuses, list counts), shared lists
you can edit by hand, an activity feed with undo, and push notifications.

## How the NFC part works

Each tag stores a plain web link like `https://your-server/t/Xb3k9Qa`. iPhones (XS and newer)
and Android phones open links from NFC tags natively, so:

- You don't need to open any app before tapping. Hold the phone to the tag and the action runs.
- The same tag works for everyone in the house, on any phone.
- Each tag also has a QR code you can print, for places where a sticker won't work.

**Writing tags:** on Android, open TapHouse in Chrome and press **Write to NFC tag**.
On iPhone, Apple doesn't allow websites to write tags, so use the free *NFC Tools* app:
Write → Add a record → URL → paste the link shown in TapHouse. NTAG213/215 stickers work well.

## Getting started (each person)

1. One person opens the app and picks **Start a new one** to create the household.
2. Share the invite code from **Setup** (the Share button) with the other person, who picks **Join**.
3. In **Setup → New tag**, pick a template (Out of milk, Dog meds, Laundry…), save it, and write it to a tag.
4. To get notifications on iPhone, tap Share → **Add to Home Screen**, open TapHouse from the home
   screen, then **Setup → Turn on notifications**. On Android, turn them on in Setup.

> **iPhone note:** a tag tap opens in Safari, and Safari keeps its own sign-in separate from the
> home-screen app. The first tap in Safari asks for the invite code once. Choose your existing
> name and you're signed in as the same person on both.

## Running it

Requires Node.js 22.13 or newer. It uses the built-in SQLite, so there are no native modules to compile.

```bash
npm install
npm start          # http://localhost:3000
npm test           # API tests
```

| Env var             | Default                   | Purpose                                                         |
| ------------------- | ------------------------- | --------------------------------------------------------------- |
| `PORT`              | `3000`                    | HTTP port                                                       |
| `DATA_DIR`          | `./data`                  | SQLite database and generated push keys                         |
| `PUBLIC_URL`        | the request's host        | Base URL used in tag links and QR codes, e.g. `https://home.example.com` |
| `VAPID_SUBJECT`     | `mailto:admin@example.com` | Contact for push services; set it to your email                |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | generated into `DATA_DIR` | Web Push keys (optional)                  |

### Deploying

Phones need to reach the server over **HTTPS** for push notifications, writing tags from Android
and installing to the home screen. Any small host with a persistent disk will do. For example:

- **Railway** (easiest, all in the browser): New Project → Deploy from GitHub repo → pick this repo.
  Right-click the service → **Attach Volume** at `/app/data`. Under Settings → Networking, click
  **Generate Domain**. Under Variables, set `PUBLIC_URL` to that `https://…up.railway.app` address.
- **Docker anywhere else** (Fly.io, a VPS…): `docker build -t taphouse .` then run it with a volume
  mounted at `/app/data`.
- **A Raspberry Pi or always-on computer at home**, published with Cloudflare Tunnel or Tailscale Funnel for HTTPS.

Set `PUBLIC_URL` before you write any tags. Tags store the full link, so if the address changes
later you'd have to rewrite them.

## Project layout

```
server/
  index.js   entry point (env config)
  app.js     REST API, tap logic, QR codes
  db.js      SQLite schema
  live.js    Server-Sent Events, so open apps update instantly
  push.js    Web Push notifications
public/      the installable web app (no build step)
test/        API tests (node --test)
```

## Ideas for later

- Reminders when a scheduled task becomes overdue (server-side timer → push)
- Per-tag “only notify X” targeting, quiet hours
- Native iOS/Android wrapper (e.g. Capacitor) for background NFC writing and a single sign-in
- Weekly summaries: who did what
