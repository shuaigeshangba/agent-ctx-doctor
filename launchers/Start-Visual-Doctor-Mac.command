#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
echo "🩺 Starting agent-ctx-doctor Visual GUI Cockpit (100% local offline)..."
node "$SCRIPT_DIR/bin/cli.js" ui -d "$SCRIPT_DIR"
