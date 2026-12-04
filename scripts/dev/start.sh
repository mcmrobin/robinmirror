#!/usr/bin/env bash
# Run MagicMirror² from the sandbox in server-only mode (view it in a browser).
set -euo pipefail
source "$(dirname "$0")/env.sh"
cd "$MM_DIR"
exec node ./serveronly
