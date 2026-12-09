# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

# The per-repo Runner snapshot (ADR-0005): a Target repo's checkout of main with its dependencies installed, plus the
# Runner's tools (git, Node, Claude Code, Docker, Postgres) and agentd. Lambda builds it on the al2023-1 MicroVM base,
# starts CMD, waits for /ready and /validate, and snapshots memory and disk; every Run restores that snapshot.
# The factory's snapshot builder zips this directory with repo.bundle, a bundle of main it fetched outside the Runner.
#
# The AWS-provided AL2023 base, for its snapshot-safe OpenSSL (ADR-0005, condition 3).
FROM public.ecr.aws/lambda/microvms:al2023-minimal

RUN dnf install -y git-core jq tar gzip findutils procps-ng util-linux shadow-utils \
      nodejs22 nodejs22-npm docker postgresql16 postgresql16-server \
 && dnf clean all \
 && ln -sf "$(command -v node-22 || command -v node)" /usr/local/bin/node \
 && ln -sf "$(command -v npm-22 || command -v npm)" /usr/local/bin/npm

# git merge-tree --write-tree (rework merges main without a worktree) needs git 2.38 or later.
RUN v="$(git version | awk '{print $3}')"; printf '2.38\n%s\n' "$v" | sort -V -C || { echo "git $v is older than 2.38" >&2; exit 1; }

# One unprivileged user for every job, which agentd runs in the docker group, for Verify too (#15, ADR-0005).
RUN useradd --create-home --home-dir /workspace/home --user-group factory

# Postgres as a plain process on loopback only, trusted only on loopback.
RUN runuser -u postgres -- initdb -D /var/lib/pgsql/data -A trust > /dev/null \
 && sed -i "s/^#\?listen_addresses.*/listen_addresses = 'localhost'/" /var/lib/pgsql/data/postgresql.conf \
 && sed -i 's/^logging_collector = on/logging_collector = off/' /var/lib/pgsql/data/postgresql.conf \
 && printf 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all ::1/128 trust\n' > /var/lib/pgsql/data/pg_hba.conf

# The agent's tools. agent.sh relies on Claude Code's bare mode and appended system prompt file (#13): a version without
# them fails the build rather than a Run. --help no longer lists every flag, so ask the parser: it names the first
# option it doesn't know, and that must be the sentinel after the two we need.
RUN npm install -g @anthropic-ai/claude-code agent-browser@0.27.0 \
 && { claude --bare --append-system-prompt-file /dev/null --factory-sentinel 2>&1 || true; } | grep -q -- "unknown option '--factory-sentinel'" \
 && (agent-browser install && touch /opt/agent-browser-ready || echo "agent-browser: Chrome not installed on this base")

# The checkout, from the bundle of main the factory fetched with a read-only token. No remote: the Runner never
# talks to GitHub, and holds no GitHub credential.
COPY repo.bundle /tmp/repo.bundle
RUN git init -q -b main /workspace/repo \
 && git -C /workspace/repo fetch -q --no-tags /tmp/repo.bundle "+refs/remotes/origin/main:refs/remotes/origin/main" \
 && git -C /workspace/repo checkout -q -B main refs/remotes/origin/main \
 && rm /tmp/repo.bundle \
 && mkdir -p /workspace/out \
 && chown -R factory:factory /workspace

# The repo's own setup, from main: .factory/setup.sh if it has one, else npm ci.
RUN runuser -u factory -- bash -c 'cd /workspace/repo && if [ -x .factory/setup.sh ]; then .factory/setup.sh; elif [ -f package-lock.json ]; then npm ci; fi'

COPY agentd.mjs start.sh prepare.sh deliver.sh agent.sh stub-agent.mjs warm.sh /opt/factory/
RUN chmod 0755 /opt/factory/*.sh

# agentd and its hooks bind inside the VM. The only way in is Lambda's MicroVM endpoint, which demands a JWE token
# scoped to agentd's port; the egress Network Connector carries no inbound traffic.
ENV AGENTD_HOST=0.0.0.0 AGENTD_PORT=8080 HOOKS_HOST=0.0.0.0 HOOKS_PORT=9000 FACTORY_WORKSPACE=/workspace FACTORY_BIN=/opt/factory
EXPOSE 8080
CMD ["/opt/factory/start.sh"]
