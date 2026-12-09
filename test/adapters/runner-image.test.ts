// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Static checks on the Runner snapshot's image definition (runner/image). Building it needs Lambda MicroVMs, so a
// human verifies the build itself; these pin the properties the security review asks for.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMAGE_DIR } from "../support/local-microvm.js";

const files = Object.fromEntries(readdirSync(IMAGE_DIR).map((f) => [f, readFileSync(join(IMAGE_DIR, f), "utf8")]));
const dockerfile = files.Dockerfile!;

describe("Runner image", () => {
  it("builds on the AWS-provided AL2023 base, for its snapshot-safe OpenSSL", () => {
    expect(dockerfile).toMatch(/^FROM public\.ecr\.aws\/lambda\/microvms:al2023-minimal$/m);
  });

  it("fails its build on a git older than 2.38 (rework merges main with git merge-tree --write-tree)", () => {
    expect(dockerfile).toContain("printf '2.38\\n%s\\n' \"$v\" | sort -V -C");
  });

  it("has no GitHub remote, URL or credential anywhere", () => {
    for (const [name, content] of Object.entries(files)) {
      expect(content, name).not.toMatch(/github\.com|remote add|GITHUB_TOKEN|ghs_|x-access-token/i);
    }
  });

  it("never pushes or rewrites history from inside the Runner", () => {
    for (const [name, content] of Object.entries(files)) {
      expect(content, name).not.toMatch(/git(\s+-C\s+\S+)?\s+push|--force|rebase/);
    }
  });

  it("keeps everything inside the MicroVM off the network: Postgres on loopback, container ports on loopback", () => {
    expect(dockerfile).toContain("listen_addresses = 'localhost'");
    expect(files["start.sh"]).toContain("dockerd --ip=127.0.0.1");
  });

  it("starts Postgres with a log file its own user can write (a /var/log one stopped it starting, 2026-12-03)", () => {
    const start = files["start.sh"]!.match(/runuser -u postgres -- pg_ctl .*/)![0];
    expect(start).toMatch(/-l \/var\/lib\/pgsql\//);
  });

  it("creates Postgres's socket directory before starting it, because the MicroVM boots with an empty /run", () => {
    const start = files["start.sh"]!;
    const mkdir = start.indexOf("install -d -o postgres -g postgres -m 0755 /run/postgresql");
    expect(mkdir).toBeGreaterThan(-1);
    expect(mkdir).toBeLessThan(start.indexOf("pg_ctl"));
  });

  it("sends Postgres's own errors to the pg_ctl log that start.sh prints, not the logging collector's directory", () => {
    expect(dockerfile).toContain("s/^logging_collector = on/logging_collector = off/");
  });

  it("holds back the snapshot when a service fails to start (a snapshot without Postgres passed as ready, 2026-12-03)", () => {
    const start = files["start.sh"]!;
    for (const service of ["dockerd", "postgres"]) expect(start).toMatch(new RegExp(`\\[start\\] ${service} failed";[^}]* failed\\+=\\(${service}\\); \\}`));
    expect(start).toMatch(/if \[ \$\{#failed\[@\]\} -eq 0 \]; then\n\s+touch \/tmp\/warm-done\nelse\n.*\/tmp\/warm-failed\n/);
    expect(start.match(/touch \/tmp\/warm-done/g)).toHaveLength(1);
    expect(files["agentd.mjs"]).toMatch(/existsSync\("\/tmp\/warm-failed"\) \? send\(res, 500/);
  });

  it("runs jobs through runuser by its absolute path, since AL2023 keeps it in /usr/sbin, off the jobs' PATH (2026-12-03)", () => {
    const users = files["agentd.mjs"]!.match(/^const USERS = .*$/m)![0];
    expect(users.match(/"runuser"/g)).toBeNull();
    expect(users.match(/"\/usr\/sbin\/runuser"/g)).toHaveLength(1);
  });

  it("runs every job, Verify's Check recipe included, as the unprivileged factory user in the docker group (#15)", () => {
    const users = files["agentd.mjs"]!.match(/^const USERS = .*$/m)![0];
    expect(users).toBe('const USERS = { agent: ["/usr/sbin/runuser", "-u", "factory", "-g", "factory", "-G", "docker", "--"] };');
  });

  it("fails the image build when the /validate warm-up job doesn't succeed (warm.sh itself always exits 0)", () => {
    expect(files["warm.sh"]).toMatch(/\nexit 0\n$/);
    expect(files["agentd.mjs"]).toMatch(/validate\.job\.exitCode === 0 \? send\(res, 200, \{\}\) : send\(res, 500/);
  });

  it("fails its build on a Claude Code without the bare mode and system prompt file agent.sh relies on", () => {
    // Asked of the parser, not --help, which no longer lists every flag: it must name the sentinel as the first unknown.
    expect(dockerfile).toContain("claude --bare --append-system-prompt-file /dev/null --factory-sentinel");
    expect(dockerfile).toContain(`grep -q -- "unknown option '--factory-sentinel'"`);
    expect(dockerfile).not.toContain("claude --help");
    expect(files["agent.sh"]).toMatch(/claude -p --bare [^\n]*\\\n\s*--append-system-prompt-file/);
  });

  it("copies every script the Runner runs into the image", () => {
    const copied = dockerfile.match(/^COPY (agentd\.mjs .*) \/opt\/factory\/$/m)![1]!.split(" ");
    expect(copied.sort()).toEqual(Object.keys(files).filter((f) => f !== "Dockerfile").sort());
  });
});
