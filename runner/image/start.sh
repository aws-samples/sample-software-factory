#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Starts the Runner's services before the snapshot: agentd, dockerd and Postgres, all reachable only inside the VM.
# agentd answers /ready with 503 until /tmp/warm-done exists, so Lambda snapshots only once they're all up. If any
# fails, /tmp/warm-failed holds back the snapshot instead: /ready answers 500 and the image build fails, so the
# scheduler retries it rather than Runs starting from a broken snapshot.
set -uo pipefail
exec > >(tee -a /var/log/factory-start.log) 2>&1

node /opt/factory/agentd.mjs &

failed=()

# Published container ports default to loopback, not the VM's interfaces.
dockerd --ip=127.0.0.1 >> /var/log/dockerd.log 2>&1 &
for _ in $(seq 1 30); do docker info > /dev/null 2>&1 && break; sleep 1; done
docker info > /dev/null 2>&1 && echo "[start] dockerd up" || { echo "[start] dockerd failed"; failed+=(dockerd); }

install -d -o postgres -g postgres -m 0755 /run/postgresql  # its socket dir; /run starts empty and nothing runs tmpfiles.d
runuser -u postgres -- pg_ctl -D /var/lib/pgsql/data -l /var/lib/pgsql/postgres.log -w start && echo "[start] postgres up" || { echo "[start] postgres failed"; cat /var/lib/pgsql/postgres.log 2>/dev/null; failed+=(postgres); }

if [ ${#failed[@]} -eq 0 ]; then
  touch /tmp/warm-done
else
  echo "[start] not ready: ${failed[*]} failed" | tee /tmp/warm-failed
fi
wait
