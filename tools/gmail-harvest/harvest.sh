#!/usr/bin/env bash
# Gmail identity harvester driver for the DeepAI Gateway swarm.
#
# Wraps github.com/jocasta-debug/gmail-account-automation (installed
# separately; it carries no license, so we invoke it rather than vendor it)
# and converts its JSONL output into ledger-ready lines for the Swarm tab.
#
# Usage:
#   ./harvest.sh 5                # create 5 identities (needs 5SIM_API_KEY)
#   ./harvest.sh --convert FILE   # convert its results JSONL for the Import modal
#
# Env: FIVE_SIM_API_KEY (required for real runs), optional TWOCAPTCHA_API_KEY.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOL_DIR="${GAA_HOME:-$HOME/.local/share/deepai-gateway/gmail-account-automation}"
VENV="${GAA_VENV:-$HOME/.local/share/deepai-gateway/gaa-venv}"

die() { echo "harvest: $*" >&2; exit 1; }

if [[ "${1:-}" == "--convert" ]]; then
  FILE="${2:?usage: harvest.sh --convert results.jsonl}"
  [[ -f "$FILE" ]] || die "no such file: $FILE"
  python3 - "$FILE" <<'PY'
import json, sys
for line in open(sys.argv[1]):
    line = line.strip()
    if not line:
        continue
    try:
        row = json.loads(line)
    except ValueError:
        continue
    if row.get("success") and row.get("email") and row.get("password"):
        extras = [x for x in (row.get("full_name"), row.get("phone_used")) if x]
        print(":".join([row["email"], row["password"], *extras]))
PY
  exit 0
fi

N="${1:-3}"
[[ -d "$TOOL_DIR" ]] || {
  echo "harvest: cloning gmail-account-automation into $TOOL_DIR"
  mkdir -p "$(dirname "$TOOL_DIR")"
  git clone -q --depth 1 https://github.com/jocasta-debug/gmail-account-automation "$TOOL_DIR"
}
[[ -x "$VENV/bin/python" ]] || {
  echo "harvest: preparing virtualenv at $VENV"
  python3 -m venv "$VENV"
  "$VENV/bin/pip" install -q --upgrade pip
  "$VENV/bin/pip" install -q playwright 2captcha-python requests Pillow
  "$VENV/bin/playwright" install chromium
}
[[ -f "$TOOL_DIR/.env" ]] || {
  cat > "$TOOL_DIR/.env" <<HEN
TWOCAPTCHA_API_KEY=${TWOCAPTCHA_API_KEY:-}
FIVE_SIM_API_KEY=${FIVE_SIM_API_KEY:?export FIVE_SIM_API_KEY first}
THREADS=1
SMS_COUNTRY=indonesia
SMS_SERVICE=google
THREAD_STAGGER=30
MAX_RETRIES=2
HEN
  echo "harvest: wrote $TOOL_DIR/.env — review/edit for country + pacing"
}
cd "$TOOL_DIR"
"$VENV/bin/python" main.py --accounts "$N" --stagger 30
OUT="$TOOL_DIR/results.jsonl"   # per its campaign OUTPUT_FILE
if [[ -f "$OUT" ]]; then
  echo
  echo "harvest: ready for the Swarm tab → Identity ledger → Import:"
  "$0" --convert "$OUT"
fi
