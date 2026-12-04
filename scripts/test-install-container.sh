#!/usr/bin/env bash
# End-to-end test of install.sh in a clean Debian container running systemd.
# Installs from this checkout's committed HEAD, then checks the services, the control panel,
# the mirror page and the updater. Needs Docker (uses sudo if your user can't reach it).
#
#   scripts/test-install-container.sh                 # Debian trixie, this machine's CPU
#   scripts/test-install-container.sh --arm64         # also emulate a Raspberry Pi's CPU (needs qemu binfmt; slow)
#   scripts/test-install-container.sh --keep          # leave the container running afterwards
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLATFORM=""; KEEP=0; BASE=debian:trixie
while [[ $# -gt 0 ]]; do
	case "$1" in
		--arm64) PLATFORM="--platform=linux/arm64"; shift ;;
		--keep) KEEP=1; shift ;;
		--base) BASE="$2"; shift 2 ;;
		*) echo "Unknown option $1" >&2; exit 1 ;;
	esac
done
DOCKER=docker
docker info >/dev/null 2>&1 || DOCKER="sudo docker"
NAME="robinmirror-test-$$"
IMAGE="robinmirror-test:${BASE//[:\/]/-}${PLATFORM:+-arm64}"
pass() { printf '\033[32m✔ %s\033[0m\n' "$*"; }
fail() { printf '\033[31m✖ %s\033[0m\n' "$*"; FAILED=1; }
FAILED=0

cleanup() { if [[ $KEEP -eq 0 ]]; then $DOCKER rm -f "$NAME" >/dev/null 2>&1 || true; else echo "Container left running: $NAME"; fi; }
trap cleanup EXIT

echo "Building test image ($BASE)…"
$DOCKER build -q $PLATFORM --build-arg BASE="$BASE" -t "$IMAGE" "$ROOT/packaging/test" >/dev/null
$DOCKER run -d $PLATFORM --name "$NAME" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
	--tmpfs /run --tmpfs /run/lock "$IMAGE" >/dev/null
in_box() { $DOCKER exec "$NAME" "$@"; }
for _ in $(seq 1 30); do in_box systemctl is-system-running 2>/dev/null | grep -qE 'running|degraded' && break; sleep 1; done

echo "Copying this checkout (committed HEAD) into the container…"
TMP="$(mktemp -d)"; git -C "$ROOT" clone -q "$ROOT" "$TMP/src"
$DOCKER cp "$TMP/src" "$NAME:/home/mirror/robinmirror-src" >/dev/null; rm -rf "$TMP"
in_box chown -R mirror: /home/mirror/robinmirror-src

echo "Running install.sh…"
START=$(date +%s)
if in_box bash /home/mirror/robinmirror-src/install.sh --user mirror --source /home/mirror/robinmirror-src --ref "$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)"; then
	pass "install.sh finished in $(( $(date +%s) - START ))s"
else
	fail "install.sh failed"; exit 1
fi

uctl() { in_box runuser -u mirror -- env XDG_RUNTIME_DIR=/run/user/1000 systemctl --user "$@"; }
sleep 5
for u in robinmirror-mm.service robinmirror.service robinmirror-update.timer; do
	if uctl is-active -q "$u"; then pass "$u is active"; else fail "$u is not active"; uctl status --no-pager "$u" | tail -15 || true; fi
done
for _ in $(seq 1 30); do in_box curl -sf http://localhost:8080/ >/dev/null && break; sleep 2; done
in_box curl -sf http://localhost:8080/ >/dev/null && pass "mirror page answers on :8080" || fail "mirror page doesn't answer"
in_box curl -sf http://localhost:8090/ | grep -q '<div id="root">' && pass "control panel UI is served on :8090" || fail "control panel UI missing"
in_box curl -sf http://localhost:8090/api/auth/session | grep -q '"setUp":false' && pass "control panel asks for a password on first visit" || fail "unexpected auth state"
in_box curl -s -o /dev/null -w '%{http_code}' http://localhost:8090/api/config | grep -q 401 && pass "API refuses requests before sign-in" || fail "API is open without sign-in"
if CHECK="$(in_box robinmirror update check 2>&1)" && ! grep -q "could not check" <<<"$CHECK"; then
	pass "robinmirror update check works when started as root"
else
	fail "update check as root: $CHECK"
fi
if CHECK="$(in_box runuser -u mirror -- robinmirror update check 2>&1)" && ! grep -q "could not check" <<<"$CHECK"; then
	pass "robinmirror update check works as the mirror user"
else
	fail "update check as the mirror user: $CHECK"
fi
in_box stat -c '%a %U' /var/lib/robinmirror | grep -q '^700 mirror' && pass "settings folder is private to the mirror user" || fail "settings folder permissions"
in_box bash -c 'test -L /opt/robinmirror/MagicMirror/modules/MMM-RobinMirror' && pass "display health module installed" || fail "display health module missing"

echo "Re-running install.sh (should be safe to repeat)…"
in_box bash /home/mirror/robinmirror-src/install.sh --user mirror --source /home/mirror/robinmirror-src --ref "$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)" >/dev/null && pass "second install run succeeded" || fail "second install run failed"
uctl is-active -q robinmirror.service && pass "control panel still running after re-install" || fail "control panel down after re-install"

echo "Uninstalling…"
in_box bash /home/mirror/robinmirror-src/uninstall.sh --user mirror --purge >/dev/null && pass "uninstall.sh --purge succeeded" || fail "uninstall failed"
in_box bash -c '! test -e /opt/robinmirror && ! test -e /var/lib/robinmirror' && pass "files removed" || fail "files left behind"

[[ $FAILED -eq 0 ]] && echo "All checks passed." || { echo "Some checks failed."; exit 1; }
