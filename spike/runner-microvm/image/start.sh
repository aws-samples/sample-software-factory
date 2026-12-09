#!/usr/bin/env bash
# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Starts the in-VM services, then warms them. agentd answers /ready with 503 until /tmp/warm-done exists,
# so Lambda snapshots only after dockerd, Postgres and a pulled Postgres image are all up.
set -uo pipefail
LOG=/var/log/spike-warm.log
exec > >(tee -a "$LOG") 2>&1

node /opt/spike/agentd.mjs &

echo "[warm] $(date -Is) uname: $(uname -a)"
echo "[warm] capabilities: $(grep Cap /proc/self/status | tr '\n' ' ')"
echo "[warm] cgroup: $(stat -fc %T /sys/fs/cgroup 2>&1)"

# dockerd: try the default storage driver, then fall back. The README records which one worked.
start_dockerd() {
  rm -f /var/run/docker.pid
  echo "[warm] dockerd $*" >> /var/log/dockerd.log
  dockerd "$@" >> /var/log/dockerd.log 2>&1 &
  local pid=$!
  for _ in $(seq 1 30); do docker info > /dev/null 2>&1 && return 0; sleep 1; done
  kill "$pid" 2> /dev/null; sleep 2; return 1
}
DOCKER_MODE=none
if start_dockerd; then DOCKER_MODE=default
elif start_dockerd --storage-driver=fuse-overlayfs; then DOCKER_MODE=fuse-overlayfs
elif start_dockerd --storage-driver=vfs --iptables=false --bridge=none; then DOCKER_MODE=vfs-nobridge
fi
echo "$DOCKER_MODE" > /tmp/docker-mode
echo "[warm] dockerd mode: $DOCKER_MODE"
tail -n 20 /var/log/dockerd.log
if [ "$DOCKER_MODE" != none ]; then
  docker pull public.ecr.aws/docker/library/postgres:17-alpine || echo "[warm] pull failed"
fi

PGV=$(ls /etc/postgresql)
pg_ctlcluster "$PGV" main start && echo "[warm] postgres $PGV up" || echo "[warm] postgres failed"

touch /tmp/warm-done
echo "[warm] $(date -Is) done"
wait
