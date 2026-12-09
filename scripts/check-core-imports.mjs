// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

// Fails if the factory core imports anything outside src/core (no AWS SDK, no adapters, no node builtins).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const coreDir = resolve("src/core");
const files = readdirSync(coreDir, { recursive: true }).filter((f) => f.endsWith(".ts")).map((f) => join(coreDir, f));
const importRe = /import\s*["']([^"']+)["']|(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g;

const violations = [];
for (const file of files) {
  for (const m of readFileSync(file, "utf8").matchAll(importRe)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    const target = spec.startsWith(".") ? resolve(dirname(file), spec) : undefined;
    if (!target || relative(coreDir, target).startsWith("..")) violations.push(`${relative(".", file)}: ${spec}`);
  }
}
if (violations.length) {
  console.error("Factory core must only import from src/core:\n  " + violations.join("\n  "));
  process.exit(1);
}
console.log(`check:core ok (${files.length} files)`);
