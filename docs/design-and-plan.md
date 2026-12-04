# RobinMirror — design and phased plan

Status: draft for review · 2026-12-04

## 1. Goal

Turn the MagicMirror² setup on a Raspberry Pi 5 wall display into something that
runs like a managed appliance:

1. **Installable and self-updating.** One install command (later a `.deb`) on a Pi
   or any Debian-family Linux. MagicMirror² core and every module update
   themselves on a schedule, and roll back automatically if an update breaks the
   mirror. Publishable so other people can use it.
2. **Configured through a UI, not files.** A web control panel (open it from the
   laptop or a phone) to browse and add modules, drag them into screen positions,
   and fill in settings with forms. Personal info such as calendar links, API keys
   and bank connections is entered in forms and stored encrypted on the Pi.
3. **Friendlier integrations, starting with money.** Connect Bank of America (and
   later other banks) read-only, and show trends for utilities (water, electricity,
   gas, internet) and spending categories on the mirror.

## 2. Build on MagicMirror², don't rewrite it

We keep vanilla MagicMirror² as the display engine and build around it.

- MagicMirror² already does the hard display work: the region layout, the
  calendar module (which handles iCal feeds, recurring events, birthdays), weather,
  clock, and 1,000+ community modules. Rewriting that is months of work for no gain.
- Upstream releases quarterly (v2.36 Apr 2026, v2.37 since) and now needs
  Node 22.22.2+ or Node 24+. Staying on upstream means we inherit fixes for free;
  our job is to make taking them painless.
- We do **not** fork MagicMirror². We pin it to release tags and drive it from
  outside, so upgrading core is just moving the pin.

What we add is a companion service, **robinmirror** (the RobinMirror service), plus one or more of our own
MagicMirror modules (starting with the finance module).

## 3. Architecture

```
 Laptop / phone browser
        │  https://mirror.local:8443  (LAN only)
        ▼
┌──────────────────────── Raspberry Pi 5 ───────────────────────────┐
│                                                                    │
│  robinmirror (Node service, systemd)                               │
│   ├─ Web UI: modules, layout editor, settings, accounts, updates   │
│   ├─ API + SQLite state store (layout, module settings, history)   │
│   ├─ Secret vault (AES-256-GCM; key readable only by the service)  │
│   ├─ Config generator → MagicMirror config.js + config.env          │
│   ├─ Updater (core + modules, health check, rollback)              │
│   └─ Connectors: SimpleFIN / Plaid sync, rules, rollups            │
│                                                                    │
│  magicmirror (systemd, Electron kiosk on the wall display)         │
│   ├─ core, pinned to a release tag                                 │
│   └─ modules/  (default + 3rd-party + MMM-HomeFinance)             │
└────────────────────────────────────────────────────────────────────┘
```

### 3.1 Processes and supervision

- Systemd user services of the mirror's account (with linger, so they run at
  boot without a login): `robinmirror-mm.service` (MagicMirror² in server-only
  mode), `robinmirror.service` (control panel), and `robinmirror-update.timer`
  for the nightly update window. This replaces pm2 / autostart scripts and gives
  restart-on-failure and logs via `journalctl --user`.
- The screen is a Chromium kiosk window started at login, instead of
  MagicMirror²'s bundled Electron. It reloads itself when the server restarts,
  which is what lets the health check see the real display, and it removes a
  large dependency from every core update.
- Everything runs as the one mirror account. A separate service account was
  considered, but the mirror itself has to read the personal values at runtime,
  so it would add moving parts without protecting anything extra.

### 3.2 Source of truth for configuration

- The control panel's SQLite database is the source of truth: which modules are
  installed, their region and order, and their settings.
- On every change, robinmirror regenerates MagicMirror's `config/config.js`
  and `config/config.env`, then asks MagicMirror to reload. MagicMirror
  substitutes `${VAR}` placeholders in `config.js` from `config.env`, and any
  variable named `SECRET_*` is redacted from the copy of the config sent to the
  browser. Calendar links, API keys and tokens are therefore written only as
  `SECRET_*` values in `config.env`. (Checked against MagicMirror² v2.38.0: the
  older `config.js.template` mechanism is deprecated and ignored.)
- `config.env` is written with mode 0600, owned by the MagicMirror user. Honest
  limit: the mirror needs the real values at runtime, so anyone with root on the
  device can read them. Encryption protects backups, exports and the database
  file, not a compromised device.
- **Import**: on first run the panel reads the existing `config.js` (and any
  `SECRET_*` values in `config.env`), turns it into control-panel state, and
  moves calendar links and API keys into the vault, so nothing has to be
  re-entered and nothing personal stays in plain text in `config.js`.

### 3.3 Control panel UI

- **Modules page**: installed modules with status (version, update available,
  errors). "Add module" searches the official third-party module list and
  installs with one click (git clone + npm install, run by the service).
- **Layout editor**: a picture of the screen divided into MagicMirror's regions
  (top_bar, top_left, top_center, top_right, upper_third, middle_center,
  lower_third, bottom_left, bottom_center, bottom_right, bottom_bar, and the two
  fullscreen layers). Drag module cards between regions and reorder them. A live
  preview iframe shows the real mirror page.
- **Module settings**: a form generated from a JSON Schema. We ship curated
  schemas for the modules you use (clock, calendar, weather, newsfeed, etc.) and
  fall back to a structured JSON editor for modules without one. We borrow ideas
  (and where licensing allows, schemas) from MMM-Config and MMM-Remote-Control.
- **Accounts and secrets**: a dedicated page for people and their calendars,
  weather API keys, and bank connections. Each calendar gets an owner (you,
  each family member), a color and symbol, and a type (events,
  birthdays, renewals). Values are write-only in the UI once saved.
- **Updates page**: current versions, what changed, update history, a
  "update now" button, per-module pinning, and one-click rollback.
- **Auth**: a password set on first run, LAN-only binding, HTTPS with a
  self-signed certificate. No exposure to the internet; remote access later
  only via something like Tailscale if wanted.

### 3.4 Calendars

- Phase 1 uses what MagicMirror's calendar module already supports: each
  person's Google Calendar "secret address in iCal format". The UI explains
  where to find it and validates the link before saving.
- Later option: Google sign-in (OAuth) to pick calendars from a list instead of
  pasting links. This needs a Google Cloud project and app verification, so it
  is not in the first release.

### 3.5 Update engine

- **Core**: follows MagicMirror's release tags (stable channel). Checks daily;
  applies in the nightly window (default 3 AM) or on demand.
- **Modules**: for each git-based module, `git fetch`, compare to the tracked
  branch or tag, and apply.
- **Safe apply** for each update:
  1. Snapshot: record current commit, back up `package-lock.json` and the
     generated config.
  2. Update: checkout new commit, `npm ci --omit=dev` (or `npm install` when no
     lockfile), check Node version requirements before touching anything.
  3. Restart MagicMirror, then health check: the server answers, the page
     loads, and the module reports no errors in the console within N seconds
     (a small helper module in the mirror reports module load errors back).
  4. If the check fails, restore the snapshot, restart, mark the update as
     bad so it isn't retried, and show a notice in the control panel.
- **Node runtime**: managed via NodeSource apt packages; the updater refuses
  a core update that needs a newer Node than installed and flags it instead.
- **Self-update** of robinmirror: through apt once we ship a `.deb`; before
  that, the same git + health-check flow.

### 3.6 Finance integration (MMM-HomeFinance)

- **Aggregator, not screen scraping.** Banks don't offer personal APIs, so we
  go through an aggregator with a read-only token. We never store your bank
  username or password.
  - **Default: SimpleFIN Bridge.** Built for personal use, a few dollars a
    year, you connect the bank on their site and paste a setup token into our
    UI. Bank of America coverage must be confirmed on their institution
    list before we commit (see open questions).
  - **Alternative: Plaid.** Wider coverage and good categories, but production
    access for a personal app needs Plaid approval and has per-account costs.
    Supported behind the same connector interface so either works.
- **Data**: transactions synced on a schedule (e.g. every 6 hours) into the local
  SQLite database. Nothing leaves the Pi except the aggregator sync itself.
- **Categorizing utilities**: rules matching payees (e.g. your water district,
  electric utility, gas company, ISP) to categories, editable in the UI, with
  suggestions learned from past transactions. Aggregator categories are the
  fallback for everything else.
- **On the mirror**: month-over-month and same-month-last-year charts per
  utility, a spending-by-category breakdown for the current month, and
  alerts such as "electricity 30% above usual".
- **Privacy on a shared screen**: a wall display is visible to guests, so the
  module supports a privacy mode (show percentages and trends, hide dollar
  amounts), time-of-day schedules, and hiding entirely.

## 4. Packaging and publishing

- **Phase A**: an install script that sets up Node, MagicMirror at a release tag,
  robinmirror, and the systemd units. Re-runnable and idempotent.
- **Phase B**: `.deb` packages for arm64 and amd64 built by GitHub Actions on
  every release, served from a GitHub Pages apt repository so `apt upgrade`
  updates robinmirror itself.
- **Phase C**: publish MMM-HomeFinance to the MagicMirror third-party module
  list, and write user docs.

## 5. Phased plan

Everything is built and tested on a development machine first (an x86-64 Ubuntu
laptop here), with MagicMirror² running in `serverOnly` mode and viewed in a
browser, sample calendars, and fake bank data. The real Pi is only touched once
the local phases work, and only with the owner's OK.

| Phase | What you get | Where |
|---|---|---|
| 0. Plan | This document, repo set up | Repo |
| 1. Local dev environment | Node runtime, MagicMirror² at a pinned release running in a browser window, sample config with demo calendars, a script to reset it to a clean state | Laptop |
| 2. Updater | Update engine for core and modules with snapshot, health check and automatic rollback; CLI to run it by hand; tests that simulate a broken module update and prove the rollback | Laptop |
| 3. Control panel MVP | Login, import an existing `config.js`, modules page, add/remove modules, layout drag-and-drop, settings forms, updates page | Laptop |
| 4. Accounts and secrets | Encrypted local store, people and calendars page, weather keys, `config.env` generation | Laptop |
| 5. Installer + services | Install script and systemd units, tested in a clean Debian container (arm64 and amd64) before any real hardware | Laptop (containers) |
| 6. Pi rollout | Read-only inventory of the Pi, private backup of its current config, then install RobinMirror and import the existing setup | Pi, with OK at each step |
| 7. Finance | SimpleFIN connector (Plaid optional), payee rules, MMM-HomeFinance with utility and category trends, privacy mode; tested with fake data before real accounts | Laptop, then Pi |
| 8. Package and publish | `.deb` + apt repo via CI, docs, module published | CI |

Phases 2 to 6 end the manual pull/rebuild/relaunch routine; phase 7 is the new feature.

## 6. Tech choices

- **Language**: TypeScript on Node 22/24 (same runtime MagicMirror needs, so
  nothing extra on the Pi).
- **Server**: Fastify; JSON state files written atomically (SQLite later for finance data);
  AES-256-GCM from Node's built-in crypto for the vault, so there are no native add-ons to build on the Pi.
- **UI**: React + Vite, built to static files served by the service;
  dnd-kit for the layout editor; settings forms generated from each module's own
  `defaults` (read in a sandboxed Node process) plus curated hints for built-in modules.
- **Tests**: Vitest for units; Playwright against a MagicMirror instance in
  `serverOnly` mode for the layout and health-check flows; a Pi-like VM or
  container in CI for the install script.

## 7. Open questions for you

1. **Pi access**: hostname or IP, and the SSH user. Is SSH key login already set
   up from this laptop?
2. **How it runs today**: pm2, autostart script, or something else? (Phase 1 will
   find out, but you may know.)
3. **Calendars**: are the family calendars shared into one Google account, or
   does each have its own iCal link today?
4. **Banking**: are you OK with a paid aggregator (SimpleFIN ~$15/year, or
   Plaid)? I'll confirm Bank of America is on SimpleFIN's list before building.
5. **Privacy on the wall**: should money show dollar amounts, or trends only by
   default?
6. **Name**: RobinMirror (decided 2026-12-04).

## 8. Keeping personal data out of this public repo

This repository is public. Personal configuration, calendar links, API keys,
bank tokens, databases and backups from the Pi never get committed. They live
only on the Pi (and in private backups), and `.gitignore` blocks the common
file names as a second line of defense. Examples and tests use made-up data.

## 9. Attribution

RobinMirror is built on top of MagicMirror², the open source modular smart
mirror platform by Michael Teeuw and the MagicMirrorOrg contributors, released
under the MIT License. RobinMirror does not fork or modify MagicMirror² core;
it installs an unmodified upstream release and configures it. See
[`NOTICE.md`](../NOTICE.md) for the full credits, including any third-party
module code or schemas we reuse (for example from MMM-Config or
MMM-Remote-Control), each under its own license.
