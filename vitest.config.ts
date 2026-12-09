// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { defineConfig } from "vitest/config";

export default defineConfig({
  // Many tests drive real git and local Runner processes, which take several seconds under a parallel run.
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 },
});
