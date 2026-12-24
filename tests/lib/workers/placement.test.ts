/**
 * Where a worker's agent may run (#538): when daax runs in a container, no
 * agent starts inside daax's own container, and an agent container sees an
 * empty .daax. Host mode keeps every choice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mode = vi.hoisted(() => ({ container: true }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const existsSync: typeof actual.existsSync = (p) =>
    p === "/.dockerenv" || p === "/run/.containerenv"
      ? p === "/.dockerenv" && mode.container
      : actual.existsSync(p);
  return { ...actual, existsSync, default: { ...actual, existsSync } };
});
const cp = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const mocked = { ...actual, ...cp };
  return { ...mocked, default: mocked };
});
vi.mock("@/server/config/constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/config/constants")>()),
  HOST_WORKSPACE_PATH: "/srv/prj",
}));
const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => sdk);
const st = vi.hoisted(() => ({
  getRun: vi.fn(),
  getWorker: vi.fn(),
  markRunStarted: vi.fn(async () => true),
  listGoals: vi.fn(async () => []),
  appendRunEvent: vi.fn(),
  setExecutorRef: vi.fn(),
  finishRun: vi.fn(async (_id: string, r: object) => r),
  recentAutomaticStatuses: vi.fn(async () => []),
  updateWorker: vi.fn(),
}));
vi.mock("@/lib/workers/store", () => st);
const mcp = vi.hoisted(() => ({
  resolveMcpServers: vi.fn(async () => ({ resolved: [], missing: [] })),
  listServerTools: vi.fn(),
}));
vi.mock("@/lib/workers/mcp", () => mcp);
vi.mock("@/lib/workers/workspace", () => ({
  resolveWorkspaceRoot: () => process.cwd(),
}));

import { engineAvailability } from "@/lib/workers/http";
import { dockerArgs, runCliEngine } from "@/lib/workers/cli-runner";
import {
  AGENT_SDK_REFUSED,
  HOST_EXECUTOR_REFUSED,
  placementError,
} from "@/lib/workers/placement";
import { executeRun } from "@/lib/workers/runner";
import { runSdkEngine } from "@/lib/workers/sdk-runner";
import type { WorkerExecutor } from "@/types/workers";

const runInput = () => ({
  runId: "11111111-2222-4333-8444-555555555555",
  nonce: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  model: null,
  workingDir: process.cwd(),
  prompts: { system: "s", user: "u" },
  policy: { allowed: [], denied: [], mcpEnabled: {} },
  servers: [],
  timeoutMs: 5_000,
  signal: new AbortController().signal,
  onEvent: async () => undefined,
});

beforeEach(() => {
  mode.container = true;
  vi.stubEnv("HOST_WORKSPACE_PATH", "");
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("placementError", () => {
  it("container mode refuses agent-sdk and host, and names the alternative", () => {
    expect(placementError({ engine: "agent-sdk", executor: "auto" })).toMatch(
      /"agent-sdk" .*use engine "claude-cli" or "codex-cli"/,
    );
    expect(placementError({ engine: "codex-cli", executor: "host" })).toMatch(
      /"host" .*use executor "auto" or "container"/,
    );
  });

  it.each(["auto", "container", undefined] as const)(
    "container mode allows the CLI engines with executor %s",
    (executor) => {
      expect(placementError({ engine: "claude-cli", executor })).toBeNull();
      expect(placementError({ engine: "codex-cli", executor })).toBeNull();
    },
  );

  it("host mode allows both", () => {
    mode.container = false;
    expect(
      placementError({ engine: "agent-sdk", executor: "host" }),
    ).toBeNull();
  });
});

describe("a saved worker is refused when it runs", () => {
  const saved = (over: object, trigger = "schedule") => {
    st.getRun.mockResolvedValue({
      id: "r",
      workerId: "w",
      status: "queued",
      trigger,
      input: "",
    });
    st.getWorker.mockResolvedValue({
      id: "w",
      name: "W",
      instructions: "",
      autonomy: "propose",
      engine: "claude-cli",
      executor: "auto",
      model: null,
      workingDir: null,
      mcpServers: [],
      timeoutSeconds: 60,
      runMode: "schedule",
      enabled: true,
      ...over,
    });
  };

  it.each([
    ["engine agent-sdk", { engine: "agent-sdk" }, AGENT_SDK_REFUSED],
    ["executor host", { executor: "host" }, HOST_EXECUTOR_REFUSED],
  ])("%s: fails with the reason, nothing started", async (_, over, message) => {
    saved(over);
    await executeRun("r", new AbortController().signal);
    expect(st.finishRun).toHaveBeenCalledWith("r", {
      status: "failed",
      error: message,
    });
    expect(mcp.resolveMcpServers).not.toHaveBeenCalled();
    expect(cp.spawn).not.toHaveBeenCalled();
    expect(sdk.query).not.toHaveBeenCalled();
  });

  it("only a failed automatic run is checked for auto-pause", async () => {
    saved({ executor: "host" }, "adhoc");
    await executeRun("r", new AbortController().signal);
    expect(st.recentAutomaticStatuses).not.toHaveBeenCalled();
    saved({ executor: "host" });
    await executeRun("r", new AbortController().signal);
    expect(st.recentAutomaticStatuses).toHaveBeenCalledTimes(1);
  });

  it("host mode still runs the agent-sdk engine", async () => {
    mode.container = false;
    cp.spawn.mockImplementation(() => {
      throw new Error("not in this test");
    });
    sdk.query.mockImplementation(async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
      };
    });
    const res = await runSdkEngine(runInput());
    expect(res.final).toMatchObject({ ok: true, summary: "done" });
  });
});

describe("the engines refuse on their own too", () => {
  it("agent-sdk", async () => {
    await expect(runSdkEngine(runInput())).rejects.toThrow(AGENT_SDK_REFUSED);
    expect(sdk.query).not.toHaveBeenCalled();
  });

  it("a CLI engine with executor host", async () => {
    await expect(
      runCliEngine({
        ...runInput(),
        engine: "claude-cli",
        executor: "host" as WorkerExecutor,
      }),
    ).rejects.toThrow(HOST_EXECUTOR_REFUSED);
    expect(cp.spawn).not.toHaveBeenCalled();
  });
});

describe("engineAvailability", () => {
  it("marks agent-sdk refused in container mode only", () => {
    cp.spawnSync.mockReturnValue({ status: 0 });
    expect(engineAvailability()["agent-sdk"]).toEqual({
      available: false,
      refused: true,
      note: AGENT_SDK_REFUSED,
    });
    mode.container = false;
    const host = engineAvailability()["agent-sdk"];
    expect(host.available).toBe(true);
    expect(host.refused).toBeUndefined();
  });
});

describe("worker container mounts", () => {
  const args = (engine: "claude-cli" | "codex-cli") =>
    dockerArgs(
      engine,
      "run-1",
      "daax-w-1",
      { host: "/srv/prj/.daax/workers/run-1" },
      "/workspace/app",
      { command: "x", args: [], env: {} },
    );
  const volumes = (a: string[]) => a.filter((_, i) => a[i - 1] === "-v");

  it.each(["claude-cli", "codex-cli"] as const)(
    "%s: .daax is hidden, the run directory is mounted",
    (engine) => {
      const a = args(engine);
      const at = a.indexOf("type=tmpfs,destination=/workspace/.daax");
      expect(a[at - 1]).toBe("--mount");
      expect(at).toBeLessThan(a.indexOf("x"));
      expect(volumes(a)).toContain(
        "/srv/prj/.daax/workers/run-1:/run/daax-worker",
      );
    },
  );

  it("each engine gets only its own login; the workspace is mounted once", () => {
    const claude = "/srv/prj/.daax/claude:/home/vscode/.claude";
    expect(volumes(args("claude-cli"))).toContain(claude);
    expect(volumes(args("codex-cli"))).not.toContain(claude);
    for (const e of ["claude-cli", "codex-cli"] as const)
      expect(volumes(args(e)).filter((v) => v.startsWith("/srv/prj:"))).toEqual(
        ["/srv/prj:/workspace"],
      );
  });

  it("runs the operator's image override, as interactive containers do", () => {
    vi.stubEnv("DAAX_AGENT_IMAGE_OVERRIDE", "example/agents:pinned");
    try {
      expect(args("claude-cli")).toContain("example/agents:pinned");
    } finally {
      vi.unstubAllEnvs();
    }
    expect(args("claude-cli")).not.toContain("example/agents:pinned");
  });
});
