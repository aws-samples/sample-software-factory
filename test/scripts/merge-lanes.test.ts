// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import { simulateLanes } from "../../scripts/sim/merge-lanes.js";

describe("the merge-stage model (#21)", () => {
  it("in race mode, sends every other ready PR back once per merge, as the core does", () => {
    // sim.ts (the real core) shows 45 base moves for a 10-Ticket burst: 9 + 8 + ... + 1. That is 10 Tickets x 3 Runs
    // plus 45 x 3 Runs (rework, Verify, review): 165 Runs, 16.5 per merged Ticket.
    const r = simulateLanes({ tickets: 10, policy: "race", seed: 1 });
    expect(r.merged).toBe(10);
    expect(r.runsPerMerged).toBeCloseTo(16.5, 0);
  });

  it("in a lane, spends at most one extra Verify per PR, and no rework or review", () => {
    const r = simulateLanes({ tickets: 10, policy: "lane", seed: 1 });
    expect(r.merged).toBe(10);
    expect(r.runsPerMerged).toBeLessThanOrEqual(4);
    expect(r.mergeVerifiesPerMerged).toBeLessThanOrEqual(1);
  });

  it("in batches, shares Verify Runs between PRs and lands every PR even when some break the batch", () => {
    const r = simulateLanes({ tickets: 24, policy: "batch", batchSize: 4, integrationFailRate: 0.2, seed: 1 });
    expect(r.merged).toBe(24);
    const clean = simulateLanes({ tickets: 24, policy: "batch", batchSize: 4, seed: 1 });
    expect(clean.mergeVerifiesPerMerged).toBeLessThan(0.5);
  });
});
