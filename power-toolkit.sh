#!/bin/bash
# Power Toolkit wrapper script
# Usage: ./power-toolkit.sh <subcommand> [options]
#
# Examples:
#   ./power-toolkit.sh close-all sleep --dry-run
#   ./power-toolkit.sh close-all restart --force -n --exclude chrome
#   ./power-toolkit.sh hibernate -n

NODE="/mnt/c/Program Files/nodejs/node.exe"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
POWER_JS="$(wslpath -w "$SCRIPT_DIR/power.js")"

if [[ $# -eq 0 ]]; then
    echo "Usage: $0 <subcommand> [options]"
    exit 1
fi

time "$NODE" "$POWER_JS" "$@"
echo "exit=$?"
