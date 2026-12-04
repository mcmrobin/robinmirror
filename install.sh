#!/usr/bin/env bash
# RobinMirror installer for Raspberry Pi OS, Debian and Ubuntu (arm64 and x86-64).
#
#   curl -fsSL https://raw.githubusercontent.com/mcmrobin/robinmirror/main/install.sh | sudo bash -s -- --kiosk
#
# Installs Node.js, MagicMirror² (latest release, server mode) and RobinMirror under /opt/robinmirror,
# keeps settings in /var/lib/robinmirror, and runs everything as user services of the mirror's account.
# Safe to run again: it updates what's there and keeps your settings.
set -euo pipefail

REPO_URL="https://github.com/mcmrobin/robinmirror.git"
MM_REPO_URL="https://github.com/MagicMirrorOrg/MagicMirror.git"
NODE_MAJOR=24

PREFIX=/opt/robinmirror
STATE=/var/lib/robinmirror
REF=main
SOURCE=""
MM_VERSION=""
MIRROR_USER="${SUDO_USER:-}"
KIOSK=0
IMPORT=""
HOST=0.0.0.0
PORT=8090
START=1

usage() {
	cat <<EOF
Usage: install.sh [options]   (run as root, e.g. with sudo)

  --user NAME         Account that runs the mirror (default: the user who ran sudo)
  --kiosk             Show the mirror full screen on this device's display when that user logs in
  --import DIR        Bring over an existing MagicMirror² install: its config, custom.css and modules
  --mm-version TAG    MagicMirror² release to install (default: latest)
  --ref REF           RobinMirror branch or tag (default: main)
  --source DIR        Install RobinMirror from a local git checkout instead of GitHub
  --port PORT         Control panel port (default: 8090)
  --host ADDR         Control panel address (default: 0.0.0.0, i.e. your home network)
  --no-start          Install and enable, but don't start the services now
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--user) MIRROR_USER="$2"; shift 2 ;;
		--kiosk) KIOSK=1; shift ;;
		--import) IMPORT="$2"; shift 2 ;;
		--mm-version) MM_VERSION="$2"; shift 2 ;;
		--ref) REF="$2"; shift 2 ;;
		--source) SOURCE="$2"; shift 2 ;;
		--port) PORT="$2"; shift 2 ;;
		--host) HOST="$2"; shift 2 ;;
		--no-start) START=0; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
	esac
done

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31mError: %s\033[0m\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "Run this as root, for example: sudo bash install.sh"
[[ -n "$MIRROR_USER" ]] || die "Say which account runs the mirror with --user NAME"
[[ "$MIRROR_USER" != root ]] || die "The mirror shouldn't run as root. Use --user with a normal account."
id "$MIRROR_USER" >/dev/null 2>&1 || die "No such user: $MIRROR_USER"
command -v apt-get >/dev/null || die "This installer supports Debian-based systems (Raspberry Pi OS, Debian, Ubuntu)."
[[ -z "$IMPORT" || -f "$IMPORT/config/config.js" ]] || die "$IMPORT doesn't look like a MagicMirror² folder (no config/config.js)"

MIRROR_HOME="$(getent passwd "$MIRROR_USER" | cut -d: -f6)"
MIRROR_UID="$(id -u "$MIRROR_USER")"
case "$(uname -m)" in
	aarch64|arm64) NODE_ARCH=arm64 ;;
	x86_64|amd64) NODE_ARCH=x64 ;;
	*) die "Unsupported CPU: $(uname -m). RobinMirror needs a 64-bit OS (arm64 or x86-64)." ;;
esac

as_user() { runuser -u "$MIRROR_USER" -- env HOME="$MIRROR_HOME" PATH="$PREFIX/node/bin:$PATH" "$@"; }

# ---------------------------------------------------------------------------
say "Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates xz-utils >/dev/null
BROWSER=""
if [[ $KIOSK -eq 1 ]]; then
	for b in chromium chromium-browser; do
		if apt-get install -y -qq "$b" >/dev/null 2>&1 && command -v "$b" >/dev/null; then BROWSER="$(command -v "$b")"; break; fi
	done
	[[ -n "$BROWSER" ]] || die "Couldn't install Chromium for the kiosk display"
fi

# ---------------------------------------------------------------------------
say "Installing Node.js $NODE_MAJOR"
mkdir -p "$PREFIX" "$STATE"
NODE_VERSION="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o "\"version\":\"v${NODE_MAJOR}\.[0-9.]*\"" | head -1 | cut -d'"' -f4)"
[[ -n "$NODE_VERSION" ]] || die "Couldn't find a Node.js $NODE_MAJOR release"
if [[ "$("$PREFIX/node/bin/node" -v 2>/dev/null || true)" != "$NODE_VERSION" ]]; then
	TMP="$(mktemp -d)"
	TAR="node-$NODE_VERSION-linux-$NODE_ARCH.tar.xz"
	( cd "$TMP"
	  curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/$TAR"
	  curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
	  grep " $TAR\$" SHASUMS256.txt | sha256sum -c - >/dev/null ) || die "Node.js download failed its checksum"
	rm -rf "$PREFIX/node.new" && mkdir -p "$PREFIX/node.new"
	tar -xJf "$TMP/$TAR" -C "$PREFIX/node.new" --strip-components=1
	rm -rf "$PREFIX/node" && mv "$PREFIX/node.new" "$PREFIX/node"
	rm -rf "$TMP"
fi
echo "Node.js $("$PREFIX/node/bin/node" -v)"
chown -R "$MIRROR_USER:" "$PREFIX" "$STATE"
chmod 700 "$STATE"

# ---------------------------------------------------------------------------
say "Installing RobinMirror ($REF)"
SRC="${SOURCE:-$REPO_URL}"
if [[ -d "$PREFIX/app/.git" ]]; then
	as_user git -C "$PREFIX/app" fetch -q "$SRC" "$REF"
	as_user git -C "$PREFIX/app" -c advice.detachedHead=false checkout -q --force FETCH_HEAD
else
	as_user git -c advice.detachedHead=false clone -q --branch "$REF" "$SRC" "$PREFIX/app"
fi
( cd "$PREFIX/app"
  as_user npm ci --no-audit --no-fund --loglevel=error
  as_user npm run --silent build:ui >/dev/null
  as_user npm prune --omit=dev --no-audit --no-fund --loglevel=error )
echo "RobinMirror $(as_user git -C "$PREFIX/app" describe --tags --always)"

# ---------------------------------------------------------------------------
MM="$PREFIX/MagicMirror"
if [[ -z "$MM_VERSION" ]]; then
	MM_VERSION="$(git ls-remote --tags --refs "$MM_REPO_URL" | sed 's#.*refs/tags/##' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1)"
fi
if [[ -d "$MM/.git" ]]; then
	say "MagicMirror² is already installed ($(as_user git -C "$MM" describe --tags --always)); RobinMirror keeps it updated"
else
	say "Installing MagicMirror² $MM_VERSION"
	as_user git -c advice.detachedHead=false clone -q --branch "$MM_VERSION" "$MM_REPO_URL" "$MM"
	( cd "$MM" && as_user env HUSKY=0 npm ci --omit=dev --omit=optional --no-audit --no-fund --loglevel=error )
fi
as_user ln -sfn "$PREFIX/app/mirror-module/MMM-RobinMirror" "$MM/modules/MMM-RobinMirror"

# ---------------------------------------------------------------------------
if [[ -n "$IMPORT" ]]; then
	say "Importing your existing MagicMirror² setup from $IMPORT"
	if [[ -f "$STATE/mirror.json" ]]; then
		echo "RobinMirror already manages this mirror's settings; skipping the config import."
	else
		for f in config.js config.env custom.css; do
			if [[ -f "$IMPORT/config/$f" ]]; then
				install -m 600 -o "$MIRROR_USER" -g "$(id -gn "$MIRROR_USER")" "$IMPORT/config/$f" "$MM/config/$f"
			fi
		done
	fi
	for dir in "$IMPORT"/modules/*/; do
		name="$(basename "$dir")"
		if [[ "$name" == default || "$name" == MMM-RobinMirror || -e "$MM/modules/$name" ]]; then continue; fi
		if [[ -d "$dir/.git" ]]; then
			url="$(git -C "$dir" remote get-url origin 2>/dev/null || true)"
			commit="$(git -C "$dir" rev-parse HEAD 2>/dev/null || true)"
			if [[ "$url" == https://* ]]; then
				echo "  $name (from $url)"
				as_user git clone -q "$url" "$MM/modules/$name" && as_user git -C "$MM/modules/$name" -c advice.detachedHead=false checkout -q "$commit" 2>/dev/null || true
			else
				echo "  $name: copying as-is (no https remote, so it can't be updated automatically)"
				cp -a "$dir" "$MM/modules/$name"
			fi
		else
			echo "  $name: copying as-is (not a git checkout, so it can't be updated automatically)"
			cp -a "$dir" "$MM/modules/$name"
		fi
		chown -R "$MIRROR_USER:" "$MM/modules/$name"
		if [[ -f "$MM/modules/$name/package.json" ]] && grep -q '"dependencies"' "$MM/modules/$name/package.json"; then
			lock=install; [[ -f "$MM/modules/$name/package-lock.json" ]] && lock=ci
			( cd "$MM/modules/$name" && as_user npm "$lock" --omit=dev --no-audit --no-fund --loglevel=error ) || echo "  $name: npm install failed; check it in the control panel"
		fi
	done
fi
if [[ ! -f "$MM/config/config.js" ]]; then
	install -m 644 -o "$MIRROR_USER" -g "$(id -gn "$MIRROR_USER")" "$PREFIX/app/packaging/default-config.js" "$MM/config/config.js"
fi
if [[ ! -f "$MM/config/custom.css" ]]; then as_user touch "$MM/config/custom.css"; fi

say "Taking over the mirror's settings (personal values move into the encrypted store)"
as_user node "$PREFIX/app/bin/robinmirror.ts" config adopt --mode systemd --mm-dir "$MM" --state-dir "$STATE"

# ---------------------------------------------------------------------------
say "Setting up services"
EXTRA_ARGS=""
if [[ $KIOSK -eq 1 ]]; then EXTRA_ARGS="--require-display"; fi
MM_PORT="$(as_user node -e 'try { const c = require(process.argv[1]); console.log(c.settings.port || 8080) } catch { console.log(8080) }' "$STATE/mirror.json")"
MM_URL="http://localhost:$MM_PORT/"
EXTRA_ARGS="--url $MM_URL $EXTRA_ARGS"
UNIT_DIR="$MIRROR_HOME/.config/systemd/user"
as_user mkdir -p "$UNIT_DIR"
for unit in robinmirror-mm.service robinmirror.service robinmirror-update.service robinmirror-update.timer; do
	sed -e "s#@PREFIX@#$PREFIX#g" -e "s#@STATE@#$STATE#g" -e "s#@HOST@#$HOST#g" -e "s#@PORT@#$PORT#g" -e "s#@EXTRA_ARGS@#$EXTRA_ARGS#g" \
		"$PREFIX/app/packaging/systemd/$unit" > "$UNIT_DIR/$unit"
	chown "$MIRROR_USER:" "$UNIT_DIR/$unit"
done

cat > /usr/local/bin/robinmirror <<EOF
#!/bin/sh
# RobinMirror command line (installed by install.sh). Always runs as the mirror's account,
# so files it touches keep the right owner even when started with sudo.
if [ "\$(id -u)" -eq 0 ]; then
	exec runuser -u "$MIRROR_USER" -- env HOME="$MIRROR_HOME" XDG_RUNTIME_DIR="/run/user/$MIRROR_UID" "\$0" "\$@"
fi
if [ "\$(id -un)" != "$MIRROR_USER" ]; then
	echo "Run robinmirror as $MIRROR_USER (or with sudo)." >&2
	exit 1
fi
exec "$PREFIX/node/bin/node" "$PREFIX/app/bin/robinmirror.ts" "\$@" --mode systemd --mm-dir "$MM" --state-dir "$STATE" $EXTRA_ARGS
EOF
chmod 755 /usr/local/bin/robinmirror

if [[ $KIOSK -eq 1 ]]; then
	as_user mkdir -p "$MIRROR_HOME/.config/autostart"
	sed -e "s#@BROWSER@#$BROWSER#" -e "s#http://localhost:8080/#$MM_URL#g" "$PREFIX/app/packaging/kiosk.desktop" > "$MIRROR_HOME/.config/autostart/robinmirror-kiosk.desktop"
	chown "$MIRROR_USER:" "$MIRROR_HOME/.config/autostart/robinmirror-kiosk.desktop"
fi

# Let the user's services run at boot, without anyone logged in.
loginctl enable-linger "$MIRROR_USER"
for _ in $(seq 1 20); do [[ -S "/run/user/$MIRROR_UID/bus" ]] && break; sleep 0.5; done
user_ctl() { runuser -u "$MIRROR_USER" -- env XDG_RUNTIME_DIR="/run/user/$MIRROR_UID" systemctl --user "$@"; }
user_ctl daemon-reload
user_ctl enable -q robinmirror-mm.service robinmirror.service robinmirror-update.timer

if [[ $START -eq 1 ]]; then
	if curl -s -o /dev/null "$MM_URL" && ! user_ctl is-active -q robinmirror-mm.service; then
		say "Something else is already serving on port $MM_PORT"
		echo "Your old MagicMirror² is probably still running. Stop it (for example: pm2 stop all && pm2 save,"
		echo "or remove its autostart entry), then run: sudo -u $MIRROR_USER XDG_RUNTIME_DIR=/run/user/$MIRROR_UID systemctl --user start robinmirror-mm robinmirror"
	else
		user_ctl restart robinmirror-mm.service robinmirror.service
		user_ctl start robinmirror-update.timer
	fi
fi

say "Done"
cat <<EOF
Control panel:  http://$(hostname).local:$PORT/   (or http://<this device's IP>:$PORT/)
Mirror page:    $MM_URL on this device
Nightly updates at about 3 AM. Command line: robinmirror --help
Your settings and encrypted personal values live in $STATE and never leave this device.
EOF
