#!/usr/bin/env node
// Build and verify the Claude Desktop extension bundle (.mcpb) from an
// already-built tree. Every release must ship a synced bundle: v2.4.2 was
// the last release with a bundle for months, pinning Desktop/Connectors
// installs to July (#145).

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";

const MCPB_CLI = "@anthropic-ai/mcpb@2.1.2";
const root = resolve(new URL("..", import.meta.url).pathname);
const out = resolve(process.argv[2] ?? join(root, "dist-mcpb"));
const stage = join(out, "stage");

/**
 * Pure-Node ZIP central directory reader so we can inspect the packed .mcpb
 * archive without depending on external unzip binaries.
 */
function readZipEntries(zipPath) {
  const buf = readFileSync(zipPath);
  const eocdSig = 0x06054b50;
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === eocdSig) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`${zipPath} is not a valid ZIP/.mcpb archive (missing EOCD)`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory in ${zipPath}`);
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;
    entries.set(name, { method, compressedSize, localHeaderOffset });
  }

  const readEntry = (name) => {
    const entry = entries.get(name);
    if (!entry) return null;
    if (buf.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local file header for ${name} in ${zipPath}`);
    }
    const localNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return inflateRawSync(raw);
    throw new Error(`Unsupported ZIP compression method ${entry.method} for ${name}`);
  };

  return { entries, readEntry };
}

function verifyPackedMcpb(bundlePath, expectedVersion) {
  const size = statSync(bundlePath).size;
  if (size <= 0) {
    throw new Error(`Packed bundle ${bundlePath} is empty`);
  }
  const { entries, readEntry } = readZipEntries(bundlePath);
  for (const required of ["manifest.json", "package.json", "build/index.js"]) {
    if (!entries.has(required)) {
      throw new Error(`Packed .mcpb archive is missing required entry: ${required}`);
    }
  }
  const embeddedManifest = JSON.parse(readEntry("manifest.json").toString("utf8"));
  const embeddedPkg = JSON.parse(readEntry("package.json").toString("utf8"));
  if (embeddedManifest.version !== expectedVersion) {
    throw new Error(
      `Packed .mcpb manifest.json=${embeddedManifest.version} does not match expected ${expectedVersion}`,
    );
  }
  if (embeddedPkg.version !== expectedVersion) {
    throw new Error(
      `Packed .mcpb package.json=${embeddedPkg.version} does not match expected ${expectedVersion}`,
    );
  }
  if (embeddedManifest.server?.entry_point !== "build/index.js") {
    throw new Error(
      `Packed .mcpb entry_point=${embeddedManifest.server?.entry_point} must be build/index.js`,
    );
  }
  return { size, entryCount: entries.size };
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
if (manifest.version !== pkg.version) {
  throw new Error(
    `manifest.json=${manifest.version} must match package.json=${pkg.version}`,
  );
}
statSync(join(root, "build", "index.js"));

rmSync(out, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const entry of [
  "build",
  "manifest.json",
  "icon.png",
  "package.json",
  "package-lock.json",
  "LICENSE",
  "README.md",
]) {
  cpSync(join(root, entry), join(stage, entry), { recursive: true });
}

const run = (cmd, args) =>
  execFileSync(cmd, args, { cwd: stage, stdio: "inherit" });
run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
run("npx", ["-y", MCPB_CLI, "validate", "manifest.json"]);

const bundle = join(out, `oilpriceapi-${pkg.version}.mcpb`);
run("npx", ["-y", MCPB_CLI, "pack", ".", bundle]);
const verified = verifyPackedMcpb(bundle, pkg.version);
console.log(
  `Packed and verified ${bundle} (${verified.size} bytes, ${verified.entryCount} archive entries, version ${pkg.version})`,
);
