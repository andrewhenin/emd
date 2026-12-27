import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  detect,
  detectResultSchema,
  directions,
  evidence,
  evidenceResultSchema,
  type InputResult,
  inputResultSchema,
  jobStatus,
  jobViewSchema,
  logs,
  logsResultSchema,
  platforms,
  startJob,
  swipe,
  tap,
  typeText,
  version,
  waitForJob,
} from "../core/index.js";

// Fast work returns its result in the same call, so the agent needs no
// job_status call (#207). 25 s keeps a 2x margin under a 60 s client timeout.
const waitSeconds = z
  .number()
  .min(0)
  .max(110)
  .optional()
  .describe(
    "How long to wait for the work to end before returning the job. Default 25, or longer where setup allowed it.",
  );

// The default wait, in seconds, of a tool whose own default is `short`. setup
// sets EMD_WAIT_SECONDS (0 to 110) for clients that let one call run that long
// (#223). Once a client has cancelled a call, the session keeps `short`.
export function defaultWait(
  short: number,
  cancelled: boolean,
  configured = process.env.EMD_WAIT_SECONDS,
): number {
  const seconds = Number(configured);
  return cancelled ||
    !configured ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds > 110
    ? short
    : seconds;
}

// How often a wait reports progress, when the call asks for it (#223).
const progressSeconds = 15;

// Waits for a job like waitForJob. While it waits it sends the job's step as
// progress, at once and then every 15 s, when the call carries a progress
// token: a client that resets its timeout on progress keeps the call alive.
// A cancelled call ends at once and calls `onCancel`. A call more than 2 s
// past its wait means this process got no CPU: one stderr line says so, and
// stderr reaches the client's log even after the client has given up (#198).
async function waitTimed(
  tool: string,
  jobId: string,
  wait: number,
  ctx: ServerContext,
  onCancel: () => void,
  since = Date.now(),
) {
  const { signal, notify, _meta } = ctx.mcpReq;
  const token = _meta?.progressToken;
  const report = () => {
    if (token === undefined) return;
    const view = jobStatus(jobId);
    notify({
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress: Math.round((Date.now() - since) / 1000),
        message: view?.step ?? view?.status,
      },
    }).catch(() => {});
  };
  report();
  const timer = setInterval(report, progressSeconds * 1000);
  signal.addEventListener("abort", onCancel, { once: true });
  try {
    const job = await waitForJob(jobId, wait, jobStatus, signal);
    const took = (Date.now() - since) / 1000;
    if (took > wait + 2) {
      console.error(
        `emd: ${tool} took ${took.toFixed(1)} s with a ${wait} s wait.`,
      );
    }
    return job;
  } finally {
    clearInterval(timer);
    signal.removeEventListener("abort", onCancel);
  }
}

// A tap's target, for the tap tool and a check's actions.
const tapTarget = {
  id: z.string().optional().describe("The element's testID."),
  text: z
    .string()
    .optional()
    .describe("Its visible text or accessibility label, exactly."),
  x: z.number().optional().describe("A point's x, in points."),
  y: z.number().optional().describe("A point's y, in points."),
};

// Actions a check runs before it reads, with the tap, type and swipe tools'
// inputs (#207).
const actions = z
  .array(
    z.union([
      z.object({ tap: z.object(tapTarget) }).strict(),
      z.object({ type: z.string() }).strict(),
      z.object({ swipe: z.enum(directions) }).strict(),
    ]),
  )
  .max(10)
  .optional()
  .describe(
    'Taps, typing and swipes to run first, in order, each as the tap, type or swipe tool would: e.g. [{"tap":{"id":"name-field"}},{"type":"Ada"},{"tap":{"text":"Save"}}]. A failed one stops the rest and the check does not count.',
  );

const reply = (result: InputResult) => ({
  content: [{ type: "text" as const, text: JSON.stringify(result) }],
  structuredContent: result,
});

function buildServer(): McpServer {
  const server = new McpServer({ name: "emd", version: version() });
  // Set once the client cancels one of EMD's calls (#223).
  let cancelled = false;
  const onCancel = () => {
    cancelled = true;
  };

  server.registerTool(
    "detect",
    {
      description:
        "Detect the mobile stack of a project directory and what launching it needs: platforms, app IDs, run commands, package manager. At a workspace root, `apps` lists the app folders to detect instead. Returns a small result, not file contents.",
      inputSchema: z.object({
        dir: z
          .string()
          .optional()
          .describe(
            "Project directory. Defaults to the server's working directory.",
          ),
      }),
      outputSchema: detectResultSchema,
    },
    async ({ dir }) => {
      const result = await detect(dir);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "launch",
    {
      description:
        "Build the app, install it on an iOS simulator or Android emulator and launch it, leaving its dev server running when the app has one (Expo). Android: Expo apps and native Gradle apps. Waits up to waitSeconds (default 25, or longer where setup allowed it): a relaunch or reload often ends in time and returns its result. A build takes minutes: then it returns the job, and you call job_status with the jobId until status is succeeded or failed.",
      inputSchema: z.object({
        dir: z
          .string()
          .optional()
          .describe(
            "Project directory. Defaults to the server's working directory.",
          ),
        platform: z
          .enum(platforms)
          .optional()
          .describe("Default: ios when the project targets iOS, else android."),
        prepare: z
          .string()
          .optional()
          .describe(
            "A command run in the project folder first, such as `make`, when a setup step makes the native project (XcodeGen, Tuist, Bazel). detect says when it is needed; the project's docs name it.",
          ),
        scheme: z
          .string()
          .optional()
          .describe(
            "iOS: the scheme to build. Default: the one named like the project, or the only one.",
          ),
        configuration: z
          .string()
          .optional()
          .describe(
            "iOS: the build configuration. Default: the one the scheme's Run action uses.",
          ),
        device: z
          .string()
          .optional()
          .describe(
            "iOS: the simulator to clone, by name or UDID. Default: the newest shut-down iPhone. Android: the AVD to run. Default: the first one.",
          ),
        timeoutSeconds: z
          .number()
          .positive()
          .optional()
          .describe(
            "How long the build may take in total. Default 3600. A build whose log stops growing for 600 s stops sooner.",
          ),
        waitSeconds,
      }),
      outputSchema: jobViewSchema,
    },
    async ({ waitSeconds: wait, ...input }, ctx) => {
      const since = Date.now();
      const started = startJob("launch", input);
      const job =
        (await waitTimed(
          "launch",
          started.jobId,
          wait ?? defaultWait(25, cancelled),
          ctx,
          onCancel,
          since,
        )) ?? started;
      return {
        content: [{ type: "text", text: JSON.stringify(job) }],
        structuredContent: job,
      };
    },
  );

  server.registerTool(
    "job_status",
    {
      description:
        "Where a job is: queued, running (with the current step and seconds), succeeded or failed. Waits up to waitSeconds (default 30, or longer where setup allowed it) and returns as soon as the job ends, so call it again right away if it is still running; do not sleep or poll in between. When finished, includes the result. For launch: the device, app ID and log directory, or on failure the reason and the first relevant error lines, not the log. For check: the verdict, which expectations were found, and a screenshot path.",
      inputSchema: z.object({
        jobId: z.string().describe("The jobId a tool such as launch returned."),
        waitSeconds: z.number().min(0).max(110).optional(),
      }),
      outputSchema: jobViewSchema,
    },
    async ({ jobId, waitSeconds }, ctx) => {
      // 30 s: a 2x margin under a 60 s client timeout (#198).
      const job = await waitTimed(
        "job_status",
        jobId,
        waitSeconds ?? defaultWait(30, cancelled),
        ctx,
        onCancel,
      );
      if (!job) {
        return {
          isError: true,
          content: [{ type: "text", text: `No job with id "${jobId}".` }],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(job) }],
        structuredContent: job,
      };
    },
  );

  server.registerTool(
    "logs",
    {
      description:
        "Tagged log lines an app wrote during a run: lines containing [EMD:<tag>], as written by console.log in the app, with time, tag and message. A run is a launch job, so pass the jobId from launch; only that app's lines since the job started are returned, never an earlier run's or another app's. Returns the most recent lines and the total count.",
      inputSchema: z.object({
        jobId: z.string().describe("The launch job whose run to read."),
        tag: z
          .string()
          .optional()
          .describe("Only lines tagged [EMD:<tag>], e.g. smoke."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("How many of the most recent lines to return. Default 50."),
      }),
      outputSchema: logsResultSchema,
    },
    async (input) => {
      const result = await logs(input);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "check",
    {
      description:
        "Check a run against what you expect, from signals a machine can read, not your own judgment: tagged log events the app wrote ([EMD:<tag>] lines) and elements on the device's screen (by testID or by text; on Android a resource-id, or a Compose test tag with testTagsAsResourceId). Give the taps, typing and swipes that lead to the moment as actions, or check right after them; a check reads again for up to 10 s what is still missing, and the log up to 5 s longer once the expected elements show. Waits up to waitSeconds (default 25, or longer where setup allowed it) and returns the finished result when the check ends in time; otherwise returns the job: call job_status until it finishes. The result's verdict is passed, failed (fix the cause and check again), stopped (the retry limit is reached: stop and report what is missing) or error (the check could not run; not counted). Your reading of the returned screenshot may be passed as agentReading; it is recorded as a second opinion and never changes the verdict. Each check rewrites the run's evidence folder and returns its path (evidenceDir) and the check names whose last verdict is not passed (notPassed).",
      inputSchema: z.object({
        jobId: z.string().describe("The launch job whose run to check."),
        logs: z
          .array(
            z.object({
              tag: z.string().describe("The tag in [EMD:<tag>], e.g. smoke."),
              message: z
                .string()
                .optional()
                .describe("Text the line's message must contain."),
            }),
          )
          .max(20)
          .optional()
          .describe("Tagged log events that must have fired during the run."),
        elements: z
          .array(
            z.object({
              id: z.string().optional().describe("The element's testID."),
              text: z
                .string()
                .optional()
                .describe("Its visible text or accessibility label, exactly."),
            }),
          )
          .max(20)
          .optional()
          .describe(
            "Elements that must be on screen now. Give id, text or both.",
          ),
        name: z
          .string()
          .optional()
          .describe(
            "The moment this check covers, e.g. after-save; its label in the evidence. The first check under a name records its expectations: a later one under it must keep each unchanged and can add more. Use a new name for a different moment. It does not change the retry count.",
          ),
        agentReading: z
          .enum(["pass", "fail"])
          .optional()
          .describe("Your reading of the screenshot. Second opinion only."),
        actions,
        base: z
          .string()
          .optional()
          .describe('Base commit ref or "auto"; passing on both is unproven.'),
        baseJobId: z
          .string()
          .optional()
          .describe("Already-launched base run ID to check against."),
        waitSeconds,
      }),
      outputSchema: jobViewSchema,
    },
    async ({ waitSeconds: wait, ...input }, ctx) => {
      const since = Date.now();
      const started = startJob("check", input);
      const job =
        (await waitTimed(
          "check",
          started.jobId,
          wait ?? defaultWait(25, cancelled),
          ctx,
          onCancel,
          since,
        )) ?? started;
      return {
        content: [{ type: "text", text: JSON.stringify(job) }],
        structuredContent: job,
      };
    },
  );

  const jobId = z.string().describe("The launch job whose app to act on.");

  server.registerTool(
    "tap",
    {
      description:
        "Tap the launched app: an element by testID or by visible text, or a point. Give one target. Waits up to 10 s for the element, and the result's seconds says how long the tap took. If it never appears, nothing is tapped. A result of sent means the tap was sent, not that the app got it; call check to see what the app did.",
      inputSchema: z.object({ jobId, ...tapTarget }),
      outputSchema: inputResultSchema,
    },
    async (input) => reply(await tap(input)),
  );

  server.registerTool(
    "type",
    {
      description:
        "Type text into the field that has focus. Tap the field first. Letters, digits and US keyboard symbols only. ok means the text shows on screen (secure fields: bullets grew by its length); this can take up to 40 s. failed says what the screen shows.",
      inputSchema: z.object({
        jobId,
        text: z.string().describe("The text to type."),
      }),
      outputSchema: inputResultSchema,
    },
    async (input) => reply(await typeText(input)),
  );

  server.registerTool(
    "swipe",
    {
      description:
        "Swipe across the middle of the screen to scroll. The direction is the way the finger moves: up shows what is further down. sent means the swipe was sent; call check to see what the app did.",
      inputSchema: z.object({
        jobId,
        direction: z.enum(directions),
      }),
      outputSchema: inputResultSchema,
    },
    async (input) => reply(await swipe(input)),
  );

  server.registerTool(
    "evidence",
    {
      description:
        "Gather a run's evidence into one folder: the checks that ran with their results, the tagged log lines, the screenshots the checks took and the project's Maestro flow files, with a manifest.json that lists them. Returns the folder, what each file in it is, and notPassed: check names in this worktree whose last verdict is not passed. Report each of them. Writing the same run again gives the same bundle.",
      inputSchema: z.object({
        jobId: z.string().describe("The launch job whose run to gather."),
      }),
      outputSchema: evidenceResultSchema,
    },
    async ({ jobId }) => {
      const result = await evidence({ jobId });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );

  return server;
}

// stdout is the protocol channel: never log to it. Serves 2025-era and
// 2026-07-28 clients from the same factory.
export function startServer(): void {
  serveStdio(buildServer);
}
