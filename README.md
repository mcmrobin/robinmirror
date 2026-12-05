# RobinMirror

RobinMirror turns a [MagicMirror²](https://github.com/MagicMirrorOrg/MagicMirror) smart mirror
into an appliance you install once and then manage from a browser. It installs MagicMirror²,
keeps it and its modules up to date on its own, and gives you a control panel for modules,
layout, calendars, and accounts, so you never edit `config.js` or SSH in to pull and rebuild.

> Status: early development. The updater, control panel and encrypted settings work on a
> development machine; the installer and finance module are next. The architecture and roadmap are in
> [docs/design-and-plan.md](docs/design-and-plan.md).

## What RobinMirror adds on top of MagicMirror²

MagicMirror² is the display engine: it draws the screen, runs the modules, and has a large
community module ecosystem. RobinMirror does not replace or fork it. It adds the parts you need
to run a mirror day to day.

| | MagicMirror² on its own | With RobinMirror |
|---|---|---|
| Install | Clone, install Node, `npm run install-mm`, set up autostart by hand | One installer (later an apt package) sets up everything as system services |
| Updates | `git pull` + `npm install` per module and for core, then restart | Nightly automatic updates of core and modules, health check, automatic rollback |
| Adding modules | Clone into `modules/`, read its README, edit `config.js` | Search and add from the control panel |
| Layout | Type region names like `top_left` in `config.js` | Drag modules onto a picture of the screen |
| Module settings | Hand-edit JavaScript objects | Forms with validation |
| Calendar links, API keys | Plain text in `config.js` | Entered in forms, stored encrypted on the device |
| Private Google calendars | Copy each calendar's secret iCal link, or run a module's sign-in script in a terminal | Sign in with Google and tick the calendars to show; the Google client file is uploaded, or reused from an imported mirror |
| Bank data | Not available | Read-only bank connection with utility and spending trends |
| Moving to a new device | Copy folders and config by hand, re-run each module's sign-in script | "Bring over an existing MagicMirror²" copies the layout, the modules the display uses (same versions, local changes and saved sign-ins included) from this device or another one over SSH |
| Running | Start it yourself, or pm2 / autostart scripts | systemd services with restart on failure and logs |

```mermaid
flowchart TB
    subgraph RM["RobinMirror (this project)"]
        direction LR
        UI["Control panel<br/>(web, LAN only)"]
        UPD["Updater<br/>health check + rollback"]
        VAULT["Encrypted local store<br/>settings + secrets"]
        GEN["Config generator"]
        FIN["Finance connector<br/>+ MMM-HomeFinance"]
    end
    subgraph MM["MagicMirror² (unmodified upstream)"]
        direction LR
        CORE["Core + display"]
        MODS["Modules<br/>clock, calendar, weather, 3rd-party"]
    end
    UI --> VAULT
    VAULT --> GEN
    GEN -->|"writes config.js + config.env"| CORE
    UPD -->|"updates and restarts"| CORE
    UPD -->|"updates"| MODS
    FIN --> MODS
    CORE --- MODS
```

## Where your data lives

This repository contains only the app. Your calendar links, bank connection, API keys, layout,
and every other customization are stored **only on the device where RobinMirror is installed**.
None of it is ever written back to this repository or sent anywhere except the service it
belongs to (for example, your calendar provider or bank aggregator).

```mermaid
flowchart LR
    subgraph GH["GitHub (public)"]
        REPO["RobinMirror app code<br/>releases + installer"]
    end
    subgraph DEV["Your Raspberry Pi or Linux box"]
        APP["RobinMirror app"]
        DATA[("Local encrypted store<br/>calendars, bank token,<br/>API keys, layout")]
        MIRROR["MagicMirror² display"]
    end
    PHONE["Your laptop or phone<br/>(browser on home network)"]
    CAL["Calendar provider<br/>(iCal links)"]
    BANK["Bank aggregator<br/>(read-only)"]
    WX["Weather API"]

    REPO -->|"install + app updates (download only)"| APP
    PHONE -->|"configure"| APP
    APP <--> DATA
    APP --> MIRROR
    MIRROR -->|"fetch events"| CAL
    APP -->|"sync transactions"| BANK
    MIRROR -->|"fetch forecast"| WX
    DATA -.->|"never uploaded"| REPO
    linkStyle 7 stroke:#d33,stroke-dasharray: 5 5
```

- Downloads flow one way: from GitHub to your device.
- Calendar links, API keys and tokens are encrypted at rest (AES-256-GCM) in the local store.
  `config.js` only holds references like `${SECRET_CALENDAR_1A2B3C}`; the mirror gets the real values
  at runtime from `config.env`, a file readable only by the mirror's user, and MagicMirror² keeps
  `SECRET_*` values out of what it sends to the browser.
- In the control panel, saved values are write-only: you can replace them, but they are never shown again.
- The control panel listens on your home network only.

## How updates work

```mermaid
sequenceDiagram
    participant T as Nightly timer
    participant U as Updater
    participant G as GitHub (MagicMirror² + modules)
    participant M as MagicMirror²
    T->>U: start update window
    U->>G: check core release tag and module commits
    G-->>U: new versions available
    U->>U: snapshot current versions and config
    U->>M: install update, restart
    U->>M: health check (page loads, modules report no errors)
    alt healthy
        U->>U: record success
    else broken
        U->>M: restore snapshot, restart
        U->>U: mark version as bad, show notice in control panel
    end
```

## Install

Not released yet. The plan is a one-line installer for Raspberry Pi OS and Debian or Ubuntu
(arm64 and amd64), followed by an apt repository so `apt upgrade` keeps RobinMirror itself
current. After install, open `https://<device>.local:8443` from a browser on the same network.

## Development

Everything is built and tested on a development machine before it goes near a real mirror.
The dev scripts set up a self-contained sandbox in `.dev/` (gitignored): a checksum-verified
Node runtime, MagicMirror² at a pinned release, and sample config with demo data only.

```bash
scripts/dev/setup.sh      # add --reset to start from a clean MagicMirror² install
scripts/dev/start.sh      # then open http://localhost:8080
```

Then run the control panel (`npm install` once first):

```bash
npm run build:ui
bin/robinmirror.ts serve            # open http://localhost:8090 and choose a password
```

The updater also works from the command line:

```bash
bin/robinmirror.ts mirror start     # run the sandbox mirror in the background
bin/robinmirror.ts update check     # what would change
bin/robinmirror.ts update run       # update, health-check, roll back anything that breaks
bin/robinmirror.ts history
bin/robinmirror.ts pin MMM-Something
npm test                            # end-to-end test: a broken module update gets rolled back
```

Health checks look at both sides of the mirror: the server (page answers, process stays up, no
errors in its log) and the display, through a tiny invisible module, `MMM-RobinMirror`, that reports
page errors back. A settings change or update that breaks either one is undone automatically.

## Built on MagicMirror²

RobinMirror would not exist without **MagicMirror²**, created by
[Michael Teeuw](https://github.com/MichMich) and maintained by the
[MagicMirrorOrg](https://github.com/MagicMirrorOrg) community under the MIT License.
RobinMirror installs and configures an unmodified upstream MagicMirror² release. It is an
independent project and is not affiliated with or endorsed by the MagicMirror² project.

See [NOTICE.md](NOTICE.md) for full third-party credits and license texts.

## License

MIT. See [LICENSE](LICENSE).
