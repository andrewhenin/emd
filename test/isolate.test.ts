import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { xcodebuildShim } from "../src/core/isolate.ts";

const dirs: string[] = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "emd-isolate-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  delete process.env.EMD_STATE_DIR;
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function setupShim() {
  const root = makeDir();
  process.env.EMD_STATE_DIR = makeDir();
  const fake = join(root, "fake-xcodebuild");
  writeFileSync(fake, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const dir = xcodebuildShim(root, join(root, "dd"), fake);
  return (args: string[]) =>
    execFileSync(join(dir, "xcodebuild"), args, { encoding: "utf8" })
      .trim()
      .split("\n");
}

test("xcodebuildShim enables compilation caching only for Debug simulator builds", () => {
  const run = setupShim();
  expect(run(["-scheme", "App", "-configuration", "Debug", "build"])).toContain(
    "COMPILATION_CACHE_ENABLE_CACHING=YES",
  );

  for (const args of [
    ["-scheme", "App", "-configuration", "Release", "build"],
    ["-list", "-json"],
    ["-scheme", "App", "-configuration", "Debug", "archive"],
    ["-scheme", "App", "-configuration", "Debug", "-sdk", "iphoneos", "build"],
  ]) {
    expect(run(args)).not.toContain("COMPILATION_CACHE_ENABLE_CACHING=YES");
  }
});
