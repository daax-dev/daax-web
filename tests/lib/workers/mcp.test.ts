import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterAll,
  afterEach,
} from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { discoverAllMcps } = vi.hoisted(() => ({ discoverAllMcps: vi.fn() }));
vi.mock("@/lib/mcp-config", () => ({ discoverAllMcps }));
// `.example` hosts never resolve, so they stand in for public hosts here. Every
// other input, literal IPs included, goes through the real guard.
vi.mock("@/lib/ssrf-guard", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/ssrf-guard")>(
      "@/lib/ssrf-guard",
    );
  return {
    ...actual,
    assertPublicHttpUrl: async (raw: unknown) => {
      if (typeof raw === "string") {
        try {
          const u = new URL(raw);
          if (
            u.hostname.endsWith(".example") &&
            (u.protocol === "https:" || u.protocol === "http:")
          )
            return { ok: true, url: raw };
        } catch {
          /* fall through to the real guard */
        }
      }
      return actual.assertPublicHttpUrl(raw);
    },
  };
});

import {
  isReadOnlyTool,
  isReservedEnvName,
  listServerTools,
  nameWords,
  resolveMcpServers,
} from "@/lib/workers/mcp";

describe("nameWords", () => {
  it("splits snake, kebab, dotted, slash and camelCase", () => {
    expect(nameWords("task_list")).toEqual(["task", "list"]);
    expect(nameWords("get-file.contents/v2")).toEqual([
      "get",
      "file",
      "contents",
      "v2",
    ]);
    expect(nameWords("listIssues")).toEqual(["list", "issues"]);
    expect(nameWords("createPullRequest")).toEqual([
      "create",
      "pull",
      "request",
    ]);
    expect(nameWords("get2Things")).toEqual(["get2", "things"]);
    expect(nameWords("")).toEqual([]);
  });
});

describe("isReadOnlyTool", () => {
  it.each([
    "task_list",
    "task_search",
    "task_view",
    "document_view",
    "get_workflow_overview",
    "milestone_list",
    "listIssues",
    "getFileContents",
  ])("%s is read-only", (name) => {
    expect(isReadOnlyTool({ name })).toBe(true);
  });

  it.each([
    "task_create",
    "task_edit",
    "task_archive",
    "task_complete",
    "milestone_add",
    "document_update",
    "createIssue",
    "list_and_delete",
    "execute_query",
    "run_sql",
    "query_sql",
    "call_api",
    "invoke_function",
    "get_and_apply",
    "list_then_sync",
    "shell_status",
    "restart_service",
    "frobnicate",
    "",
  ])("%s is a write (or unknown → write)", (name) => {
    expect(isReadOnlyTool({ name })).toBe(false);
  });

  it("annotations win over the name", () => {
    expect(
      isReadOnlyTool({
        name: "frobnicate",
        annotations: { readOnlyHint: true },
      }),
    ).toBe(true);
    expect(
      isReadOnlyTool({
        name: "task_create",
        annotations: { readOnlyHint: true },
      }),
    ).toBe(true);
    expect(
      isReadOnlyTool({
        name: "task_list",
        annotations: { readOnlyHint: false },
      }),
    ).toBe(false);
    expect(
      isReadOnlyTool({
        name: "task_list",
        annotations: { readOnlyHint: true, destructiveHint: true },
      }),
    ).toBe(false);
    expect(isReadOnlyTool({ name: "task_list", annotations: {} })).toBe(true);
  });
});

describe("isReservedEnvName", () => {
  it.each([
    "DATABASE_URL",
    "PGPASSWORD",
    "PGHOST",
    "DAAX_WS_TOKEN_SECRET",
    "WORKERS_MAX_CONCURRENT",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "OPENAI_API_KEY",
    "NEXT_PUBLIC_X",
    "NODE_OPTIONS",
    "PATH",
    "HOME",
    "SHELL",
    "LD_PRELOAD",
    "DYLD_INSERT_LIBRARIES",
    "HOST_WORKSPACE_PATH",
  ])("%s is reserved", (name) => {
    expect(isReservedEnvName(name)).toBe(true);
  });

  it.each([
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "LINEAR_API_KEY",
    "PATHS",
    "MY_HOME",
    "XDAAX_Y",
  ])("%s is not reserved", (name) => {
    expect(isReservedEnvName(name)).toBe(false);
  });
});

describe("resolveMcpServers", () => {
  beforeEach(() => discoverAllMcps.mockReset());

  it("inline: passes through only named env vars that are present, never others", async () => {
    const env = {
      GITHUB_TOKEN: "ghp_x",
      OTHER_SECRET: "nope",
    } as unknown as NodeJS.ProcessEnv;
    const { resolved, missing } = await resolveMcpServers(
      [
        {
          kind: "inline",
          id: "gh",
          type: "stdio",
          command: "gh-mcp",
          envPassthrough: ["GITHUB_TOKEN", "NOT_SET"],
        },
        {
          kind: "inline",
          id: "remote",
          type: "http",
          url: "https://x.example/mcp",
        },
      ],
      "/workspace",
      env,
    );
    expect(missing).toEqual([]);
    expect(resolved).toEqual([
      {
        id: "gh",
        type: "stdio",
        command: "gh-mcp",
        args: [],
        url: undefined,
        env: { GITHUB_TOKEN: "ghp_x" },
      },
      {
        id: "remote",
        type: "http",
        command: undefined,
        args: [],
        url: "https://x.example/mcp",
        env: {},
      },
    ]);
    // Discovery is not consulted when there are no refs.
    expect(discoverAllMcps).not.toHaveBeenCalled();
  });

  it("inline: reserved names are never passed through, even when listed", async () => {
    const env = {
      GITHUB_TOKEN: "ghp_x",
      DATABASE_URL: "postgres://u:pw@db/daax",
      DAAX_WS_TOKEN_SECRET: "s",
      ANTHROPIC_API_KEY: "sk-ant",
      PATH: "/evil",
    } as unknown as NodeJS.ProcessEnv;
    const { resolved } = await resolveMcpServers(
      [
        {
          kind: "inline",
          id: "gh",
          type: "stdio",
          command: "gh-mcp",
          envPassthrough: [
            "GITHUB_TOKEN",
            "DATABASE_URL",
            "DAAX_WS_TOKEN_SECRET",
            "ANTHROPIC_API_KEY",
            "PATH",
          ],
        },
      ],
      "/workspace",
      env,
    );
    expect(resolved[0].env).toEqual({ GITHUB_TOKEN: "ghp_x" });
  });

  it("ref: resolves from discovery, reports missing and invalid-URL refs", async () => {
    discoverAllMcps.mockReturnValue({
      mcps: [
        {
          id: "github",
          config: { command: "npx", args: ["gh"], env: { GH_TOKEN: "t" } },
        },
        { id: "remote", config: { url: "https://r.example/mcp" } },
        { id: "badurl", config: { type: "http", url: "ftp://x" } },
        { id: "noconfig" },
      ],
    });
    const { resolved, missing } = await resolveMcpServers(
      [
        { kind: "ref", id: "github" },
        { kind: "ref", id: "remote" },
        { kind: "ref", id: "badurl" },
        { kind: "ref", id: "noconfig" },
        { kind: "ref", id: "ghost" },
      ],
      "/workspace/proj",
      {} as unknown as NodeJS.ProcessEnv,
    );
    expect(discoverAllMcps).toHaveBeenCalledWith("/workspace/proj");
    expect(resolved).toEqual([
      {
        id: "github",
        type: "stdio",
        command: "npx",
        args: ["gh"],
        url: undefined,
        env: { GH_TOKEN: "t" },
      },
      {
        id: "remote",
        type: "http",
        command: undefined,
        args: [],
        url: "https://r.example/mcp",
        env: {},
      },
    ]);
    expect(missing).toEqual([
      "badurl (invalid URL)",
      "noconfig (not found in MCP configuration)",
      "ghost (not found in MCP configuration)",
    ]);
  });
});

describe("listServerTools (stdio)", () => {
  const dir = mkdtempSync(join(tmpdir(), "daax-mcp-test-"));
  const server = join(dir, "server.js");
  // A minimal line-delimited JSON-RPC MCP server. Tool names echo the cwd
  // and an env var so the test can see what the child was started with.
  writeFileSync(
    server,
    `const rl = require("readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (process.env.HANG) return;
  if (m.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) + "\\n");
  if (m.id === 2) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [
    { name: "task_list" },
    { name: "task_create" },
    { name: "frob", annotations: { readOnlyHint: true } },
    { name: "cwd=" + process.cwd() },
    { name: "token=" + (process.env.MY_TOKEN || "") },
    { nope: 1 },
  ] } }) + "\\n");
});
`,
  );
  const base = {
    id: "fake",
    type: "stdio" as const,
    command: process.execPath,
    args: [server],
  };

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("lists and classifies tools, in the given cwd, with only the server env", async () => {
    const tools = await listServerTools(
      { ...base, env: { MY_TOKEN: "abc" } },
      { cwd: dir },
    );
    expect(tools).toEqual([
      { name: "task_list", readOnly: true },
      { name: "task_create", readOnly: false },
      { name: "frob", readOnly: true },
      { name: `cwd=${realpathSync(dir)}`, readOnly: false },
      { name: "token=abc", readOnly: false },
    ]);
  });

  it("rejects when aborted", async () => {
    const controller = new AbortController();
    const p = listServerTools(
      { ...base, env: { HANG: "1" } },
      { cwd: dir, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 200);
    await expect(p).rejects.toThrow();
  });

  it("rejects when the command cannot start", async () => {
    await expect(
      listServerTools({
        ...base,
        command: join(dir, "missing-binary"),
        env: {},
      }),
    ).rejects.toThrow(/failed to start|exited/);
  });
});

describe("listServerTools (http)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([302, 307])("does not follow a %i redirect", async (status) => {
    // Only the first address is checked by the guard, so a second one named
    // by a redirect must never be contacted.
    let reached = 0;
    const target = createServer((_req, res) => {
      reached++;
      res.setHeader("content-type", "application/json");
      res.end('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}');
    });
    const listen = (s: Server) =>
      new Promise<string>((done) =>
        s.listen(0, "127.0.0.1", () =>
          done(`http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`),
        ),
      );
    const targetUrl = await listen(target);
    const front = createServer((_req, res) => {
      res.writeHead(status, { location: targetUrl });
      res.end();
    });
    const url = await listen(front);
    try {
      await expect(
        listServerTools({ id: "remote", type: "http", url, env: {} }),
      ).rejects.toThrow();
      expect(reached).toBe(0);
    } finally {
      front.close();
      target.close();
    }
  });

  it("completes the handshake (notifications/initialized) before tools/list", async () => {
    const methods: string[] = [];
    let initialized = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        const msg = JSON.parse(init.body);
        methods.push(msg.method);
        const headers = { "mcp-session-id": "s1" };
        if (msg.method === "notifications/initialized") {
          initialized = true;
          return new Response(null, { status: 202, headers });
        }
        if (msg.method === "tools/list" && !initialized) {
          return Response.json(
            { jsonrpc: "2.0", id: msg.id, error: { code: -32002 } },
            { headers },
          );
        }
        const result =
          msg.method === "tools/list" ? { tools: [{ name: "task_list" }] } : {};
        return Response.json(
          { jsonrpc: "2.0", id: msg.id, result },
          { headers },
        );
      }),
    );
    const tools = await listServerTools({
      id: "remote",
      type: "http",
      url: "https://r.example/mcp",
      env: {},
    });
    expect(methods).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(tools).toEqual([{ name: "task_list", readOnly: true }]);
  });

  it("SSRF (#482 A2): private, loopback, metadata and non-http URLs never resolve", async () => {
    discoverAllMcps.mockReturnValue({
      mcps: [
        { id: "pg", config: { type: "http", url: "http://10.0.0.5:5432/" } },
        { id: "meta", config: { url: "http://169.254.169.254/latest" } },
      ],
    });
    const { resolved, missing } = await resolveMcpServers(
      [
        { kind: "ref", id: "pg" },
        { kind: "ref", id: "meta" },
        {
          kind: "inline",
          id: "loop",
          type: "http",
          url: "http://127.0.0.1:4201/",
        },
        {
          kind: "inline",
          id: "file",
          type: "http",
          url: "file:///etc/passwd",
        },
      ],
      "/workspace/proj",
      {} as unknown as NodeJS.ProcessEnv,
    );
    expect(resolved).toEqual([]);
    expect(missing).toEqual([
      "pg (invalid URL)",
      "meta (invalid URL)",
      "loop (invalid URL)",
      "file (invalid URL)",
    ]);
  });
});
