# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# Runner spike (#2): a per-repo snapshot of the reference repo (cohort-005-project, live-run-through).
# Lambda runs this on top of the al2023-1 MicroVM base image, starts CMD, waits for /ready, and snapshots
# memory and disk. Every Run restores that snapshot.
#
# Debian rather than the AL2023 container image, for parity with the reference's .sandcastle/Dockerfile and
# for Chrome's apt dependencies. Caveat recorded in the README: Debian's OpenSSL is not the snapshot-safe build.
FROM public.ecr.aws/docker/library/node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl jq ca-certificates dnsutils iproute2 procps psmisc time \
      docker.io iptables fuse-overlayfs \
      postgresql postgresql-client \
    && rm -rf /var/lib/apt/lists/*

# Postgres as a plain process: loopback only, trust only on loopback, inside a disposable VM.
RUN PGV=$(ls /etc/postgresql) \
 && sed -i "s/^#\?listen_addresses.*/listen_addresses = 'localhost'/" /etc/postgresql/$PGV/main/postgresql.conf \
 && printf 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all ::1/128 trust\n' > /etc/postgresql/$PGV/main/pg_hba.conf

# The agent's tools, as the reference workflow installs them.
RUN npm install -g @anthropic-ai/claude-code agent-browser@0.27.0 && agent-browser install --with-deps

# The checkout, baked in from a git bundle (no GitHub credentials, no clone at Run time).
COPY repo.bundle /tmp/repo.bundle
RUN git init -q -b live-run-through /workspace/repo \
 && git -C /workspace/repo fetch -q --update-head-ok /tmp/repo.bundle "$(git bundle list-heads /tmp/repo.bundle | head -1 | cut -d' ' -f2):refs/heads/live-run-through" \
 && git -C /workspace/repo checkout -q -f live-run-through \
 && git -C /workspace/repo remote add origin https://github.com/ai-hero-dev/cohort-005-project.git \
 && rm /tmp/repo.bundle
WORKDIR /workspace/repo
RUN npm ci && npm run db:migrate && npm run db:seed

# Prove the fast local checks pass at build time; the Run re-runs them from the snapshot.
RUN git config --global user.email spike@example.invalid && git config --global user.name runner-spike \
 && npm run check

COPY agentd.mjs start.sh /opt/spike/
RUN chmod +x /opt/spike/start.sh

# agentd binds all interfaces inside the VM: the only way in is Lambda's endpoint, which demands a JWE token
# minted with lambda:CreateMicrovmAuthToken. Hooks listen on 9000, separate from the exec port 8080.
ENV AGENTD_HOST=0.0.0.0 AGENTD_PORT=8080 HOOKS_PORT=9000
EXPOSE 8080 9000
CMD ["/opt/spike/start.sh"]
