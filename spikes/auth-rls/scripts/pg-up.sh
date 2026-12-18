#!/usr/bin/env bash
# スパイク用の使い捨て PostgreSQL 16 クラスタを起動する（ローカル専用）。
# - データは一時ディレクトリに置き、pg-down.sh で停止・削除する
# - ブートストラップ用のスーパーユーザー postgres は Unix ソケット（trust）だけで使う
# - アプリ用ロール（app_user / auth_user / sf_owner）は TCP（127.0.0.1）＋ scram-sha-256 で接続する
# 使い方: bash spikes/auth-rls/scripts/pg-up.sh
set -euo pipefail

PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
SPIKE_PG_DIR="${SPIKE_PG_DIR:-/tmp/safeflow-spike-pg}"
SPIKE_PG_PORT="${SPIKE_PG_PORT:-54329}"
DATA_DIR="$SPIKE_PG_DIR/data"
SOCK_DIR="$SPIKE_PG_DIR/sock"

run_as_pg() {
  if [ "$(id -u)" = "0" ]; then
    # initdb / postgres は root では動かないため postgres ユーザーで実行する
    su postgres -s /bin/bash -c "$*"
  else
    bash -c "$*"
  fi
}

if [ ! -d "$DATA_DIR" ]; then
  mkdir -p "$DATA_DIR" "$SOCK_DIR"
  if [ "$(id -u)" = "0" ]; then chown -R postgres:postgres "$SPIKE_PG_DIR"; fi
  run_as_pg "'$PG_BIN/initdb' -D '$DATA_DIR' -U postgres --auth-local=trust --auth-host=scram-sha-256 --encoding=UTF8 --locale=C.UTF-8 >/dev/null"
fi

run_as_pg "'$PG_BIN/pg_ctl' -D '$DATA_DIR' -l '$SPIKE_PG_DIR/server.log' -w \
  -o \"-p $SPIKE_PG_PORT -k $SOCK_DIR -c listen_addresses=127.0.0.1\" start" >/dev/null

echo "started. admin(socket): host=$SOCK_DIR port=$SPIKE_PG_PORT user=postgres"
echo "export SPIKE_PG_SOCKET_DIR=$SOCK_DIR SPIKE_PG_PORT=$SPIKE_PG_PORT"
