# TapHouse

Shared household tasks and lists that you trigger by tapping NFC tags.

Stick cheap NFC stickers around the house. Tapping one with your phone records something
for the whole household, and everyone else sees it straight away:

| Tag on…            | Tag type          | What a tap does                                                         |
| ------------------ | ----------------- | ----------------------------------------------------------------------- |
| the fridge         | **Add to a list** | Adds “Milk” to Groceries. It won't add a duplicate if it's already there. |
| the dog's pill box | **Log a task**    | Logs “Dog meds” and pings your partner. If they already did it in the last 2 hours, you get a warning before it's logged again. |
| the washing machine | **Cycle a status** | Moves Laundry through Washing → In the dryer → Ready to fold → Put away |
| the car's dashboard | **Car log**       | Opens a quick form: what you did, at how many miles, what it cost |

The app also has a home board (what's due or overdue, current statuses, list counts), shared lists
you can edit by hand, an activity feed with undo, and push notifications.

**Upkeep** tracks chores that come around every few weeks or months (sweep the stairs monthly,
clean the couch every 2 months) and yearly seasonal ones (cover the outdoor spigots by Nov 1,
start the sprinklers by Apr 15), with a built-in list of spring-cleaning and winter-prep ideas.
Everyone gets a push reminder when one comes due, only between 9am and 8pm local time.

**Car** tracks maintenance by miles, by time, or both, whichever comes first (oil every 5,000 mi
or 6 months, wipers every 12 months). Snap a photo of a receipt and it's itemized and
categorized for you to check, then counted in spending by category. Receipts are read on the
server with Tesseract OCR, so no account or API key is needed. Setting `ANTHROPIC_API_KEY`
switches reading to Claude, which handles crumpled or faded receipts better.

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
| `DATA_DIR`          | `./data`                  | SQLite database, receipt photos and generated push keys         |
| `PUBLIC_URL`        | the request's host        | Base URL used in tag links and QR codes, e.g. `https://home.example.com` |
| `VAPID_SUBJECT`     | `mailto:admin@example.com` | Contact for push services; set it to your email                |
| `ANTHROPIC_API_KEY` | unset (uses OCR)          | Optional: read receipts with Claude instead of Tesseract         |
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
  upkeep.js  due dates for occasional and yearly chores
  reminders.js  push reminders for upkeep, in waking hours
  vehicles.js   car service status by miles and/or time
  receipts.js   receipt reading (Tesseract OCR, or Claude) and parsing
public/      the installable web app (no build step)
test/        API tests (node --test)
```

## Ideas for later

- Reminders when a scheduled task becomes overdue (server-side timer → push)
- Per-tag “only notify X” targeting, quiet hours
- Native iOS/Android wrapper (e.g. Capacitor) for background NFC writing and a single sign-in
- Weekly summaries: who did what
