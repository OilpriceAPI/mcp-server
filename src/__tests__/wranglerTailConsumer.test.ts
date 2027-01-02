// static-policy-test
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function stripJsonComments(input: string): string {
  return input.replace(/^\s*\/\/.*$/gm, "");
}

describe("wrangler.jsonc tail_consumers", () => {
  it("attaches metiri-edge-radar-tail for zero-latency mcp.oilpriceapi.com observability", () => {
    const raw = readFileSync(resolve(process.cwd(), "wrangler.jsonc"), "utf8");
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      tail_consumers?: Array<{ service: string }>;
    };
    expect(parsed.tail_consumers).toEqual(
      expect.arrayContaining([{ service: "metiri-edge-radar-tail" }]),
    );
  });
});
