// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { checkRepos, dealToRepos } from "../../scripts/load/github.js";

describe("the load scripts' Target repos (#40)", () => {
  it("take one repo, or several joined by commas", () => {
    expect(checkRepos("factory-org/load")).toEqual(["factory-org/load"]);
    expect(checkRepos("factory-org/load,factory-org/load-2")).toEqual(["factory-org/load", "factory-org/load-2"]);
  });

  it.each(["", "not-a-repo", "factory-org/load,", "factory-org/load,factory-org/load"])("refuse %j", (value) => {
    expect(() => checkRepos(value)).toThrow(/--repo/);
  });

  it("deal Tickets round robin, so each repo's count differs by at most one", () => {
    const plan = dealToRepos([1, 2, 3, 4, 5], ["a/x", "a/y"]);
    expect(plan).toEqual([
      { repo: "a/x", item: 1 },
      { repo: "a/y", item: 2 },
      { repo: "a/x", item: 3 },
      { repo: "a/y", item: 4 },
      { repo: "a/x", item: 5 },
    ]);
    expect(dealToRepos([1, 2], ["a/x"]).every((p) => p.repo === "a/x")).toBe(true);
  });
});
