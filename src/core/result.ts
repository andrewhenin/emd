import { z } from "zod";
import { packageManagers, platforms, stackIds } from "./adapter.js";
import { backendIds } from "./device/backend.js";

const perPlatform = z.object({
  ios: z.string().optional(),
  android: z.string().optional(),
});

// One schema for the result: the CLI prints it, the MCP tool declares it.
export const detectResultSchema = z.object({
  verdict: z.enum(["detected", "none"]),
  root: z.string(),
  stack: z.enum(stackIds).optional(),
  platforms: z.array(z.enum(platforms)).optional(),
  appIds: perPlatform.optional(),
  // Why `launch` cannot go on: the app config could not be read (for example,
  // dependencies are not installed), or an ios/ folder exists with no iOS app ID
  // in the config.
  problem: z.string().optional(),
  needsPrepare: z.string().optional(),
  commands: z.object({ run: perPlatform, server: z.string() }).optional(),
  packageManager: z.enum(packageManagers).optional(),
  maestroFlows: z.array(z.string()).optional(),
  notes: z.array(z.string()).optional(),
  // At a workspace root that is not an app itself: the workspace packages EMD
  // can detect, relative to the root. Run detect on one of them.
  apps: z.array(z.string()).optional(),
});

export type DetectResult = z.infer<typeof detectResultSchema>;

export const launchResultSchema = z.object({
  verdict: z.enum(["launched", "failed", "unsupported"]),
  root: z.string(),
  // Why it failed or is unsupported, in one line.
  reason: z.string().optional(),
  // First relevant error lines from the build or server log.
  errors: z.array(z.string()).optional(),
  // The build log's last lines, when a build was stopped for time and no line
  // looked like an error. Progress, not errors.
  lastLines: z.array(z.string()).optional(),
  // What to do next, when EMD knows the cause of a failure (#285). `safe`: the
  // agent may do it without asking the user.
  fix: z.object({ do: z.string(), safe: z.boolean() }).optional(),
  // How many launches in a row in this folder failed this same way, this one
  // included. Set from 2.
  repeated: z.number().optional(),
  // The platform and device this launch used: a simulator UDID and name, or an
  // emulator serial and its AVD.
  platform: z.enum(platforms).optional(),
  device: z.object({ id: z.string(), name: z.string() }).optional(),
  appId: z.string().optional(),
  appPid: z.number().optional(),
  // The iOS app ID that Expo's build wrote to the app config (ios.bundleIdentifier)
  // because the app had none. Absent when the app already had one.
  appIdSet: z.string().optional(),
  // Why a reload did not work and the app was relaunched instead.
  reloadFailed: z.string().optional(),
  // The Metro port reserved for this worktree; set on a failure after it was.
  port: z.number().optional(),
  // The dev server left running for the app; the next launch in this worktree
  // stops it.
  metro: z.object({ pid: z.number(), port: z.number() }).optional(),
  // The log stream that captures the app's tagged lines; the next launch in
  // this worktree stops it.
  logStream: z.object({ pid: z.number() }).optional(),
  // Whether the Xcode build ran, an installed build was reused, an earlier
  // build was installed again, or the running app was reloaded from the dev
  // server; why it was not reused.
  build: z
    .object({
      action: z.enum(["built", "reused", "installed", "reloaded"]),
      reason: z.string().optional(),
      // xcodebuild's own seconds, from its timing summary (#208). Its slowest
      // steps are at the end of build.log.
      xcodebuildSeconds: z.number().optional(),
    })
    .optional(),
  // Set when AXe is installed: seconds `launch` waited until AXe could read the
  // app's screen, and AXe's last error when the time ran out (the verdict stays
  // launched).
  screen: z
    .object({ waited: z.number(), error: z.string().optional() })
    .optional(),
  // This worktree's own build folder, and what it and its simulator weigh.
  derivedData: z.string().optional(),
  diskMB: z
    .object({ derivedData: z.number(), simulator: z.number() })
    .optional(),
  // Full build and server logs live here; read them only when needed.
  logDir: z.string().optional(),
  seconds: z.number().optional(),
  // Seconds each phase took, in order (#203): project, replace, clone, boot,
  // server, reuse or build, open, screen. Only the phases that ran.
  phases: z.record(z.string(), z.number()).optional(),
});

export type LaunchResult = z.infer<typeof launchResultSchema>;

const fellBackSchema = z
  .array(z.object({ backend: z.enum(backendIds), reason: z.string() }))
  .optional();

// A tap, typing or swipe (decisions 0009, 0019). ok: typed text shows on
// screen. sent: the backend sent the tap or swipe; only a check shows whether
// the app reacted. failed: it could not, and `reason` says why.
export const inputResultSchema = z.object({
  verdict: z.enum(["ok", "sent", "failed"]),
  reason: z.string().optional(),
  backend: z.enum(backendIds).optional(),
  fellBack: fellBackSchema,
  // A tap by testID or text: seconds from start to finish, which includes
  // the wait for the element. `type`: seconds until the text showed.
  seconds: z.number().optional(),
  // `type`: the rest of the text, when it had to be typed a second time.
  retyped: z.string().optional(),
  // `type` in a secure field: what could and could not be confirmed.
  note: z.string().optional(),
});

export type InputResult = z.infer<typeof inputResultSchema>;

// The verdict comes only from log events and UI elements. The agent's own
// reading of a screenshot is recorded next to it as a second opinion and never
// changes the verdict.
export const checkResultSchema = z.object({
  // passed: every expectation met. failed: one was not, and a retry is allowed.
  // unproven: passed on both base and change (#272).
  // stopped: the retry limit is reached, so stop and report. error: the check
  // could not run (no app, no simulator); it does not count as an attempt.
  verdict: z.enum(["passed", "failed", "unproven", "stopped", "error"]),
  reason: z.string().optional(),
  // Failed checks so far for this check name, and how many are allowed.
  attempt: z.number().optional(),
  retryLimit: z.number().optional(),
  // Seconds the check read again for what was missing; absent when the first
  // read decided.
  waited: z.number().optional(),
  // Seconds each step took: actions, logs, screen, wait (between reads),
  // screenshot, evidence. Only the steps that ran (#14 audit).
  phases: z.record(z.string(), z.number()).optional(),
  logs: z
    .array(
      z.object({
        tag: z.string(),
        message: z.string().optional(),
        found: z.boolean(),
      }),
    )
    .optional(),
  elements: z
    .array(
      z.object({
        id: z.string().optional(),
        text: z.string().optional(),
        found: z.boolean(),
      }),
    )
    .optional(),
  // Which backend read the screen (decision 0004), and the backends it passed
  // over first, each with why. Absent when no element was checked.
  backend: z.enum(backendIds).optional(),
  fellBack: fellBackSchema,
  secondOpinion: z
    .object({
      // A screenshot of the screen as it was checked.
      screenshot: z.string().optional(),
      // Why no screenshot was taken. The check doesn't fail because of it.
      screenshotError: z.string().optional(),
      // The agent's reading of that screenshot, when it gave one.
      agent: z.enum(["pass", "fail"]).optional(),
      // Whether that reading matches the verdict.
      agrees: z.boolean().optional(),
    })
    .optional(),
  // The run's evidence folder, rewritten after this check (#207), and the
  // worktree's check names whose last verdict is not passed. Report each.
  evidenceDir: z.string().optional(),
  notPassed: z.array(z.string()).optional(),
  // The actions the check ran before it read, in order, with each outcome
  // (#207). A failed action stops the rest and the read.
  actions: z.array(inputResultSchema).optional(),
  // Base-commit check verdict (#272): passing on both base and change is `unproven`.
  base: z
    .object({
      commit: z.string().optional(),
      jobId: z.string().optional(),
      verdict: z.enum(["passed", "failed", "not_comparable", "error"]),
      changeVerdict: z.enum(["passed", "failed"]),
      reason: z.string().optional(),
      seconds: z.number().optional(),
      buildAction: z
        .enum(["built", "reused", "installed", "reloaded"])
        .optional(),
    })
    .optional(),
});

export type CheckResult = z.infer<typeof checkResultSchema>;

export const evidenceResultSchema = z.object({
  verdict: z.enum(["written", "failed"]),
  // Why it failed, in one line.
  reason: z.string().optional(),
  // The bundle folder, and what each file in it is.
  dir: z.string().optional(),
  layout: z.record(z.string(), z.string()).optional(),
  // How much went in. Checks are only those that ran.
  checks: z.number().optional(),
  // Check names in this worktree whose last verdict is not passed. Absent
  // when every check got back to a pass. Report each one.
  notPassed: z.array(z.string()).optional(),
  logLines: z.number().optional(),
  screenshots: z.number().optional(),
  flows: z.number().optional(),
});

export type EvidenceResult = z.infer<typeof evidenceResultSchema>;

// What a caller sees of a job: enough to know where it is, small enough to
// poll. `result` appears once the job has finished.
export const jobViewSchema = z.object({
  jobId: z.string(),
  kind: z.enum(["launch", "check"]),
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  // What the job is doing now, while it runs.
  step: z.string().optional(),
  // Since the job started (since it was created while still queued).
  seconds: z.number(),
  // A launch result or a check result, by `kind`.
  result: z.union([launchResultSchema, checkResultSchema]).optional(),
});

export type JobView = z.infer<typeof jobViewSchema>;

export const logsResultSchema = z.object({
  verdict: z.enum(["ok", "failed"]),
  // Why it failed, in one line.
  reason: z.string().optional(),
  // Start of the window the lines come from (ISO).
  since: z.string().optional(),
  // How many tagged lines matched; `lines` holds only the most recent ones.
  total: z.number().optional(),
  lines: z
    .array(z.object({ time: z.string(), tag: z.string(), message: z.string() }))
    .optional(),
});

export type LogsResult = z.infer<typeof logsResultSchema>;
