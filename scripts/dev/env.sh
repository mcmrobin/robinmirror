# Shared settings for the dev scripts. Source this file; don't run it.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEV="$ROOT/.dev"
NODE_VERSION="${NODE_VERSION:-v24.23.0}"
MM_VERSION="${MM_VERSION:-v2.38.0}"
MM_DIR="$DEV/MagicMirror"
export PATH="$DEV/node/bin:$PATH"
