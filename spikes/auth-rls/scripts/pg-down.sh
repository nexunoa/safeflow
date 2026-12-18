#!/usr/bin/env bash
# pg-up.sh で起動したクラスタを停止し、データを削除する。
set -euo pipefail

PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
SPIKE_PG_DIR="${SPIKE_PG_DIR:-/tmp/safeflow-spike-pg}"
DATA_DIR="$SPIKE_PG_DIR/data"

if [ -d "$DATA_DIR" ]; then
  if [ "$(id -u)" = "0" ]; then
    su postgres -s /bin/bash -c "'$PG_BIN/pg_ctl' -D '$DATA_DIR' -m fast -w stop" || true
  else
    "$PG_BIN/pg_ctl" -D "$DATA_DIR" -m fast -w stop || true
  fi
fi
rm -rf "$SPIKE_PG_DIR"
echo "stopped and removed $SPIKE_PG_DIR"
