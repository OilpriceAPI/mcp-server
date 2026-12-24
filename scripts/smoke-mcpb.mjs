#!/usr/bin/env node
// CI smoke test for the Claude Desktop bundle (.mcpb) (#145).
// Builds and verifies the .mcpb archive in an isolated temp directory so PR CI
// catches manifest.json schema or version drift before a release tag is cut.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tempDir = mkdtempSync(join(tmpdir(), "oilpriceapi-mcpb-smoke-"));

try {
  execFileSync(
    process.execPath,
    [join(root, "scripts", "package-mcpb.mjs"), tempDir],
    { cwd: root, stdio: "inherit" },
  );
  const bundle = join(tempDir, `oilpriceapi-${pkg.version}.mcpb`);
  const stat = statSync(bundle);
  if (stat.size <= 0) {
    throw new Error(`Expected non-empty .mcpb bundle at ${bundle}`);
  }
  process.stdout.write(
    `MCPB desktop bundle smoke passed: oilpriceapi-${pkg.version}.mcpb (${stat.size} bytes)\n`,
  );
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
