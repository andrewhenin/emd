import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { cli } from "./helpers.ts";

test("emd prints its version", () => {
  const out = execFileSync("node", ["dist/bin.js"], { encoding: "utf8" });
  expect(out).toMatch(/^emd \d+\.\d+\.\d+/);
});

test("the package ships one bin, emd; the MCP server is `emd mcp`", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
    bin: Record<string, string>;
  };
  expect(pkg.bin).toEqual({ emd: "dist/bin.js" });
});

test.each([
  ["setup --help", ["setup", "--help"], "--help"],
  ["tap x --label y", ["tap", "x", "--label", "y"], "--label"],
  ["launch --help", ["launch", "--help"], "--help"],
  ["launch --platform (missing value)", ["launch", "--platform"], "--platform"],
  [
    "launch --platform --device iPhone (ambiguous value)",
    ["launch", "--platform", "--device", "iPhone"],
    "--platform",
  ],
  ["gc extra (unexpected positional)", ["gc", "extra"], "extra"],
])(
  "bad CLI arguments (%s) print one usage line and exit 2",
  (_name, args, token) => {
    const result = cli(...args);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    const lines = result.stderr.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^emd: /);
    expect(lines[0]).toContain(token);
    expect(lines[0]).toContain("Commands: ");
  },
);
