/**
 * The herdr-claude bootstrap, run in the pinned agent image (#473).
 *
 * The unit tests only read the generated command, so they stayed green while
 * herdr rejected its flags. This runs it with the image's own herdr. Claude is
 * always a stub: it replaces the real one before the container starts, and the
 * container has no network.
 *
 * Run with `bun run test:agent-image`. Needs Docker.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_CONTAINER_IMAGE } from "@/server/config/constants";
import { buildFullCommand } from "@/server/handlers/command-handler";

const CLAUDE = "/home/vscode/.local/share/pnpm/claude";
const docker = (...args: string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const stubDir = mkdtempSync(join(tmpdir(), "daax-herdr-"));
const containers: string[] = [];

/** Start the bootstrap on a terminal, as the command typed into the shell. */
function start(command: string, stub: string): string {
  const name = `daax-herdr-test-${randomBytes(4).toString("hex")}`;
  docker(
    ...["create", "-t", "--name", name, "--network", "none"],
    ...["-u", "vscode", "-w", "/workspace", DEFAULT_CONTAINER_IMAGE],
    ...["/bin/zsh", "-lc", buildFullCommand(command, "agent-container")],
  );
  containers.push(name);
  const file = join(stubDir, name);
  writeFileSync(file, `#!/bin/sh\n${stub}\n`);
  chmodSync(file, 0o755); // Not writeFileSync's mode, which the umask reduces.
  docker("cp", file, `${name}:${CLAUDE}`);
  docker("start", name);
  return name;
}

const logs = (name: string) => docker("logs", name);
/** The command line of the container's first process, the user's terminal. */
const terminal = (name: string) =>
  docker("exec", name, "sh", "-c", "tr '\\0' ' ' </proc/1/cmdline").trim();

async function waitFor(name: string, what: string, done: () => boolean) {
  const deadline = Date.now() + 45_000;
  while (!done()) {
    if (Date.now() > deadline) {
      throw new Error(`${what} did not happen; terminal:\n${logs(name)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

beforeAll(() => {
  try {
    docker("image", "inspect", DEFAULT_CONTAINER_IMAGE);
  } catch {
    docker("pull", "-q", DEFAULT_CONTAINER_IMAGE);
  }
});

afterAll(() => {
  for (const name of containers) docker("rm", "-fv", name);
  rmSync(stubDir, { recursive: true, force: true });
});

describe("herdr-claude bootstrap in the pinned agent image (#473)", () => {
  it("runs Claude in a pane of session daax and attaches to that session", async () => {
    const name = start(
      `herdr-claude --dangerously-skip-permissions "two words"`,
      `{ echo "cwd=$PWD"; printf 'arg=%s\\n' "$@"; } >/tmp/stub-claude\nsleep 600`,
    );
    await waitFor(
      name,
      "attaching to the session",
      () => terminal(name) === "herdr --session daax",
    );

    expect(docker("exec", name, "cat", "/tmp/stub-claude").split("\n")).toEqual(
      ["cwd=/workspace", "arg=--dangerously-skip-permissions", "arg=two words"],
    );

    const herdr = (...args: string[]) =>
      docker("exec", "-u", "vscode", name, "herdr", ...args);
    const { result } = JSON.parse(herdr("--session", "daax", "pane", "list"));
    expect(result.panes).toHaveLength(1);
    expect(result.panes[0]).toMatchObject({ cwd: "/workspace", focused: true });
    // The default session was never started.
    expect(JSON.parse(herdr("status", "server", "--json")).running).toBe(false);

    const files = docker("exec", name, "sh", "-c", "cat /tmp/daax-herdr-*.log");
    expect(files + logs(name)).not.toContain("unknown option");
  });

  it("prints Claude's output and leaves an interactive shell when Claude does not start", async () => {
    const name = start("herdr-claude", `echo "stub-$((6*7)) refused"; exit 3`);
    await waitFor(
      name,
      "falling back to a shell",
      () => terminal(name) === "/bin/zsh -l",
    );

    expect(logs(name)).toContain("Failed to start Claude via Herdr:");
    expect(logs(name)).toContain("stub-42 refused");
    expect(logs(name)).not.toContain("unknown option");
    expect(docker("inspect", "-f", "{{.State.Running}}", name)).toBe("true");
  });
});
