// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { FakeGitHub } from "../../src/fakes/fake-github.js";
import { FACTORY_APP_LOGIN } from "../../src/fakes/fake-github.js";
import { describeGitHubContract } from "./github.contract.js";

const REPO = "factory-org/target";

describeGitHubContract("FakeGitHub", async () => {
  const github = new FakeGitHub();
  github.addCollaborator(REPO, "alice");
  github.fileTicket({ repo: REPO, number: 1, title: "Contract Ticket", author: "alice" });
  github.setFile({ repo: REPO, ref: "main", path: "README.md", content: "# target\n" });
  let n = 0;
  return {
    github,
    repo: REPO,
    ticket: 1,
    collaborator: "alice",
    outsider: "mallory",
    appLogin: FACTORY_APP_LOGIN,
    mainFile: { path: "README.md", content: "# target\n" },
    async commit({ parent, files }) {
      const sha = `contract-commit-${++n}`;
      github.defineCommit({ repo: REPO, sha, files, ...(parent === "main" ? {} : { parent }) });
      return { location: `memory://bundles/${sha}.bundle`, headSha: sha, ...(parent === "main" ? {} : { baseSha: parent }) };
    },
    activityDelayMs: 0,
    async unlabelTicket(label) {
      github.unlabel({ repo: REPO, ticket: 1, label });
    },
    async cleanup() {},
  };
});
