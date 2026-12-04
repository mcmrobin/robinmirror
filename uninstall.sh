#!/usr/bin/env bash
# Remove RobinMirror's services. Keeps /opt/robinmirror and your settings unless you pass --purge.
set -euo pipefail
PREFIX=/opt/robinmirror
STATE=/var/lib/robinmirror
MIRROR_USER="${SUDO_USER:-}"
PURGE=0
while [[ $# -gt 0 ]]; do
	case "$1" in
		--user) MIRROR_USER="$2"; shift 2 ;;
		--purge) PURGE=1; shift ;;
		*) echo "Usage: uninstall.sh [--user NAME] [--purge]" >&2; exit 1 ;;
	esac
done
[[ $EUID -eq 0 ]] || { echo "Run as root, e.g. sudo bash uninstall.sh" >&2; exit 1; }
[[ -n "$MIRROR_USER" ]] || { echo "Say which account runs the mirror with --user NAME" >&2; exit 1; }
HOME_DIR="$(getent passwd "$MIRROR_USER" | cut -d: -f6)"
UID_N="$(id -u "$MIRROR_USER")"
user_ctl() { runuser -u "$MIRROR_USER" -- env XDG_RUNTIME_DIR="/run/user/$UID_N" systemctl --user "$@"; }

user_ctl disable --now robinmirror.service robinmirror-mm.service robinmirror-update.timer 2>/dev/null || true
rm -f "$HOME_DIR"/.config/systemd/user/robinmirror{,-mm,-update}.service "$HOME_DIR"/.config/systemd/user/robinmirror-update.timer
rm -f "$HOME_DIR/.config/autostart/robinmirror-kiosk.desktop" /usr/local/bin/robinmirror
user_ctl daemon-reload 2>/dev/null || true
echo "Services removed. Linger is left on for $MIRROR_USER (turn it off with: loginctl disable-linger $MIRROR_USER)."
if [[ $PURGE -eq 1 ]]; then
	rm -rf "$PREFIX" "$STATE"
	echo "Removed $PREFIX and $STATE, including your saved settings and encrypted values."
else
	echo "Kept $PREFIX and $STATE. Run with --purge to delete them too."
fi
