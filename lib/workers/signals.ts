/**
 * Project signals: git and GitHub state collected by daax itself with fixed,
 * read-only commands (no shell, argument arrays only), then handed to the
 * agent in its prompt. The agent gets no shell, so it cannot turn a "read"
 * command into a write (see plan.ts READ_BUILTINS).
 *
 * Host mode only. git honours settings stored in the repository it runs in,
 * and in container mode the workspace is shared with agent containers, so the
 * web process runs neither git nor gh (which calls git) there: every signal is
 * reported as not available.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

const SIGNAL_TIMEOUT_MS = 20_000;
const MAX_SIGNAL_CHARS = 6_000;

interface SignalCommand {
  label: string;
  command: string;
  args: string[];
}

export const SIGNAL_COMMANDS: readonly SignalCommand[] = [
  {
    label: "git status",
    command: "git",
    args: ["status", "--short", "--branch"],
  },
  {
    label: "recent commits",
    command: "git",
    args: ["log", "-15", "--date=short", "--format=%h %ad %an %s"],
  },
  {
    label: "open pull requests",
    command: "gh",
    args: [
      "pr",
      "list",
      "--state",
      "open",
      "--limit",
      "20",
      "--json",
      "number,title,headRefName,isDraft,reviewDecision,updatedAt",
    ],
  },
  {
    label: "recent CI runs",
    command: "gh",
    args: [
      "run",
      "list",
      "--limit",
      "10",
      "--json",
      "databaseId,workflowName,status,conclusion,headBranch,createdAt",
    ],
  },
];

function runOne(
  cmd: SignalCommand,
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      cmd.command,
      cmd.args,
      {
        cwd,
        env: env as NodeJS.ProcessEnv,
        timeout: SIGNAL_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const why = (stderr || err.message).trim().split("\n")[0];
          resolve(`(unavailable: ${why.slice(0, 200)})`);
          return;
        }
        const out = stdout.trim() || "(none)";
        resolve(
          out.length > MAX_SIGNAL_CHARS
            ? `${out.slice(0, MAX_SIGNAL_CHARS)}… [truncated]`
            : out,
        );
      },
    );
  });
}

const NOT_AVAILABLE =
  "(not available: daax runs in a container and does not run git or gh in the workspace. This says nothing about the project's state; report it as unknown.)";

/**
 * Any one sign of a container is enough. This is stricter than isHostMode()
 * (lib/host-shell-access.ts), which needs all of them, because here the safe
 * answer when unsure is "container".
 */
function runsInContainer(): boolean {
  return (
    !!process.env.HOST_WORKSPACE_PATH ||
    existsSync("/.dockerenv") ||
    existsSync("/run/.containerenv")
  );
}

/** Collect every signal; failures are reported inline, never thrown. */
export async function collectSignals(
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  const outputs = runsInContainer()
    ? SIGNAL_COMMANDS.map(() => NOT_AVAILABLE)
    : await Promise.all(
        SIGNAL_COMMANDS.map((c) => runOne(c, cwd, env, signal)),
      );
  return SIGNAL_COMMANDS.map(
    (c, i) =>
      `### ${c.label} (\`${c.command} ${c.args.join(" ")}\`)\n${outputs[i]}`,
  ).join("\n\n");
}
