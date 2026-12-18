#!/bin/bash
# Murad WhatsApp watchdog — VM replace hole /etc/systemd/system muche jay,
# tai workspace theke unit abar install kore server chaliye dey.
# 403/401 logged-out (exit 42 / health-e disconnected-403|401) hole kichui kore na:
# number rokkha, pairing lagbe — spam reconnect na.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
UNIT_SRC="$DIR/murad-whatsapp.service"
UNIT_DST="/etc/systemd/system/murad-whatsapp.service"
LOG="$DIR/watchdog.log"
ts() { date -u +%FT%TZ; }

# Logged-out obostha? health.json-e sesh event disconnected-403/401 hole thamo.
if grep -q '"event":"disconnected-40[13]"' "$DIR/health.json" 2>/dev/null; then
  echo "$(ts) watchdog: logged-out (403/401) — restart korlam na, pairing lagbe" >> "$LOG"
  echo "LOGGED_OUT pairing lagbe"
  exit 42
fi

# Unit missing ba alada hole workspace theke install.
if ! cmp -s "$UNIT_SRC" "$UNIT_DST" 2>/dev/null; then
  cp "$UNIT_SRC" "$UNIT_DST"
  systemctl daemon-reload
  systemctl enable murad-whatsapp.service >/dev/null 2>&1
  echo "$(ts) watchdog: unit install+enable korlam (VM replace-er por)" >> "$LOG"
fi

if [ "$(systemctl is-active murad-whatsapp.service 2>/dev/null)" != "active" ]; then
  systemctl start murad-whatsapp.service
  echo "$(ts) watchdog: service start dilam" >> "$LOG"
  sleep 25
fi

# Health fresh + connected kina jachai.
python3 - "$DIR/health.json" <<'PY'
import json, sys, datetime
try:
    h = json.load(open(sys.argv[1]))
    at = datetime.datetime.fromisoformat(h["at"].replace("Z", "+00:00"))
    age = (datetime.datetime.now(datetime.timezone.utc) - at).total_seconds()
    ok = h.get("status") == "connected" and age < 600
    print("CONNECTED" if ok else f"NOT_CONNECTED status={h.get('status')} age={int(age)}s")
    sys.exit(0 if ok else 1)
except Exception as e:
    print("NOT_CONNECTED health pora jayni:", e)
    sys.exit(1)
PY
