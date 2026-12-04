#!/usr/bin/env bash
# Set up a self-contained development sandbox in .dev/ (gitignored):
# a checksum-verified Node runtime, MagicMirror² at a pinned release, and sample config.
# Re-runnable. Use --reset to wipe MagicMirror² and start clean.
set -euo pipefail
source "$(dirname "$0")/env.sh"

if [[ "${1:-}" == "--reset" ]]; then rm -rf "$MM_DIR"; fi
mkdir -p "$DEV/dl"

case "$(uname -m)" in
	x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
esac

if [[ "$("$DEV/node/bin/node" -v 2>/dev/null || true)" != "$NODE_VERSION" ]]; then
	echo "Installing Node $NODE_VERSION into .dev/node"
	TAR="node-$NODE_VERSION-linux-$ARCH.tar.xz"
	( cd "$DEV/dl"
	  curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/$TAR"
	  curl -fsSLO "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
	  grep " $TAR\$" SHASUMS256.txt | sha256sum -c - )
	rm -rf "$DEV/node" && mkdir -p "$DEV/node"
	tar -xJf "$DEV/dl/$TAR" -C "$DEV/node" --strip-components=1
fi

if [[ ! -d "$MM_DIR/.git" ]]; then
	echo "Cloning MagicMirror² $MM_VERSION"
	git -c advice.detachedHead=false clone -q --branch "$MM_VERSION" \
		https://github.com/MagicMirrorOrg/MagicMirror.git "$MM_DIR"
	( cd "$MM_DIR" && npm ci --omit=dev --omit=optional --no-audit --no-fund )
fi

# Sample config only on first setup; after that the control panel owns config.js.
[[ -f "$MM_DIR/config/config.js" ]] || cp "$ROOT/dev/config.js" "$MM_DIR/config/config.js"
# RobinMirror's display-health reporter (linked, so edits in the repo apply immediately).
ln -sfn "$ROOT/mirror-module/MMM-RobinMirror" "$MM_DIR/modules/MMM-RobinMirror"
[[ -f "$MM_DIR/config/config.env" ]] || cp "$ROOT/dev/config.env.example" "$MM_DIR/config/config.env"
chmod 600 "$MM_DIR/config/config.env"
[[ -f "$MM_DIR/config/custom.css" ]] || : > "$MM_DIR/config/custom.css"
echo "Ready. Start with scripts/dev/start.sh, then open http://localhost:8080"
