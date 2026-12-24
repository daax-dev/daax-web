/**
 * Command Handler
 *
 * Handles execution of commands in terminal sessions,
 * including special handling for AI tools like Claude and OpenCode.
 */

import { WebSocket } from "ws";
import { IPty } from "../sessions/types";
import { hasSession } from "../sessions/session-manager";

/**
 * Where the pty's shell runs. The /home/vscode/.local/share/pnpm paths below
 * exist only in daax's agent image (user vscode). A `local` or `shell-tmux`
 * pty runs where the terminal server runs — the operator's host, or the
 * daax-web/terminal image, which runs as `node` and has no /home/vscode — so
 * there the command is typed verbatim and the login shell's PATH resolves it.
 */
export type CommandTarget = "agent-container" | "local";

/** mode=container is `docker run` or `docker exec` into a daax agent container. */
export function commandTarget(mode: string): CommandTarget {
  return mode === "container" ? "agent-container" : "local";
}

/**
 * Commands whose expansion runs as a NEW agent container's own command instead
 * of being typed into its already-running shell.
 *
 * `herdr-claude` expands (buildFullCommand) to a ~1000-character multi-stage
 * bootstrap: PATH export, presence check, background server + poll loop,
 * workspace create, agent start, exec. Typed into the pty, the shell echoes the
 * whole wall of text at the user before anything happens. Run as the
 * container's `zsh -c` argument it does the same thing with nothing echoed.
 *
 * Only commands whose expansion ends by exec'ing a long-running process (or an
 * interactive shell on every failure path) belong here: a container command
 * that returns exits the container.
 */
export function isInlineBootstrapCommand(command: string): boolean {
  return /^herdr-claude(?:\s|$)/.test(command);
}

/**
 * Whether this session's command is the container's own command (see
 * isInlineBootstrapCommand): only for `docker run` of a new agent container.
 * `docker exec` into an existing one, and local shells, still get it typed in.
 * The container backend and the connection handler both decide by this, so a
 * command is never run twice nor not at all.
 */
export function runsAsContainerCommand(
  mode: string,
  containerName: string,
  command: string,
): boolean {
  return (
    mode === "container" && !containerName && isInlineBootstrapCommand(command)
  );
}

/**
 * Build the full command string, handling special cases for AI tools.
 */
/**
 * The absolute binaries a `local` pty types in place of a bare `claude` or
 * `codex`, when the operator's launcher names them (deploy/host/daax-host.sh
 * exports them resolved from the service's own PATH).
 *
 * A bare name is resolved by the operator's login shell, whose rc files reorder
 * PATH per host: on kinsale 2026-09-26 `claude --resume` resolved to a pnpm
 * global Claude Code 2.0.50 instead of the native 2.1.283, which ran the
 * session on a stale build and — because it overwrites its own argv — hid
 * `--resume <id>` from agentd, so the resumed session could never be observed.
 *
 * Read from this process's environment (the pty's is stripped of DAAX_*), and
 * honoured only as an absolute path of plain characters: anything else is
 * ignored rather than interpolated into a shell line.
 */
const HOST_BINARY_ENV: Record<string, string> = {
  claude: "DAAX_HOST_CLAUDE_BIN",
  codex: "DAAX_HOST_CODEX_BIN",
};
const SAFE_ABSOLUTE_PATH = /^\/[A-Za-z0-9._\/-]+$/;

type Env = Readonly<Record<string, string | undefined>>;

export function hostBinaryFor(
  tool: string,
  env: Env = process.env,
): string | undefined {
  const name = HOST_BINARY_ENV[tool];
  const value = name ? env[name] : undefined;
  return value && SAFE_ABSOLUTE_PATH.test(value) ? value : undefined;
}

function pinLocalBinary(command: string, env: Env): string {
  const match = /^(claude|codex)(?=\s|$)/.exec(command);
  if (!match) return command;
  const bin = hostBinaryFor(match[1], env);
  return bin ? bin + command.slice(match[1].length) : command;
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Start Claude in a pane of the herdr session `daax`, then attach to it.
 *
 * Every herdr call names the session: without `--session` herdr talks to its
 * default session, and the final attach would open another, empty one.
 *
 * `pane run` starts Claude rather than `agent start`, which only succeeds once
 * herdr recognises a Claude ready for input, and otherwise reports a timeout
 * while Claude runs. herdr says nothing about a `pane run` command that fails,
 * so the script checks that something other than the pane's shell stays in the
 * foreground for two seconds.
 *
 * Each step that fails prints its log and leaves an interactive shell.
 */
function buildHerdrClaudeCommand(claudeArgs: string): string {
  const herdr = "herdr --session daax";
  const claude = "/home/vscode/.local/share/pnpm/claude";
  const claudeCommand = claudeArgs ? `${claude} ${claudeArgs}` : claude;
  const log = (step: string) => `/tmp/daax-herdr-${step}.log`;
  const orShell = (message: string, step: string) =>
    `|| { echo "${message}"; cat ${log(step)} 2>/dev/null; exec /bin/zsh -l; }`;
  const running = `${herdr} status server --json 2>/dev/null | grep -q '"running":true'`;

  return [
    "export PATH=/usr/local/bin:/home/vscode/.local/share/pnpm:/home/vscode/.local/bin:$PATH",
    'command -v herdr >/dev/null 2>&1 || { echo "Herdr is not installed in this container image. Pull or rebuild the configured Daax agent image."; exec /bin/zsh -l; }',
    // The braces keep `&` from putting everything before it in the background,
    // and from standing directly before `&&`, which is a syntax error.
    `{ ${herdr} server >${log("server")} 2>&1 & }`,
    `for i in $(seq 1 100); do ${running} && break; sleep 0.1; done`,
    `${running} ${orShell("Herdr server failed to start:", "server")}`,
    // In `a && b && c || shell`, a failure of any of the three opens the shell,
    // so the handler two lines down also covers `workspace create`.
    `${herdr} workspace create --cwd "$PWD" --label "Daax" --focus >${log("workspace")} 2>&1`,
    `pane=$(grep -o '"pane_id":"[^"]*"' ${log("workspace")} | head -n 1 | cut -d '"' -f 4)`,
    `[ -n "$pane" ] ${orShell("Failed to create the Herdr workspace:", "workspace")}`,
    `${herdr} pane run "$pane" ${shellQuote(claudeCommand)} >${log("claude")} 2>&1 ${orShell("Failed to start Claude via Herdr:", "claude")}`,
    // $up counts consecutive checks, 0.2s apart, that found Claude running.
    `up=0; for i in $(seq 1 75); do ${herdr} pane process-info --pane "$pane" >${log("process")} 2>&1; ` +
      `shell_pid=$(grep -o '"shell_pid":[0-9]*' ${log("process")} | cut -d : -f 2); ` +
      `front_pid=$(grep -o '"foreground_process_group_id":[0-9]*' ${log("process")} | cut -d : -f 2); ` +
      `if [ -n "$shell_pid" ] && [ -n "$front_pid" ] && [ "$front_pid" != "$shell_pid" ]; then up=$((up+1)); else up=0; fi; ` +
      `[ "$up" -ge 10 ] && break; sleep 0.2; done`,
    `[ "$up" -ge 10 ] || { ${herdr} pane read "$pane" >${log("claude")} 2>&1; false; } ${orShell("Failed to start Claude via Herdr:", "claude")}`,
    `exec ${herdr}`,
  ].join(" && ");
}

export function buildFullCommand(
  command: string,
  target: CommandTarget,
  env: Env = process.env,
): string {
  if (target === "local") return pinLocalBinary(command, env);
  if (/^herdr-claude(?:\s|$)/.test(command)) {
    return buildHerdrClaudeCommand(command.replace(/^herdr-claude\s*/, ""));
  }

  // For claude command, use full path to avoid PATH issues during shell init
  if (command === "claude" || command.startsWith("claude ")) {
    const claudePath = "/home/vscode/.local/share/pnpm/claude";
    const claudeArgs = command.replace(/^claude\s*/, "");

    return `exec ${claudePath}${claudeArgs ? " " + claudeArgs : ""}`;
  }

  // For opencode command, set PATH with /usr/local/bin FIRST (musl fix on Alpine)
  // then run opencode from that path
  if (command === "opencode" || command.startsWith("opencode ")) {
    // PATH must have /usr/local/bin first for the musl wrapper fix, but preserve existing PATH
    return `export PATH=/usr/local/bin:/home/vscode/.local/share/pnpm:/home/vscode/.local/bin:$PATH && ${command}`;
  }

  // For copilot command, use the pnpm shim by full path, like gemini/codex.
  // It used to run `node .../pnpm/global/5/node_modules/@github/copilot/index.js`
  // directly, a musl workaround for the old Alpine agent images. Every current
  // agent image is Debian (glibc), and pnpm's global store is now `global/v11`
  // with a package entry that is no longer `index.js`, so that path exists in
  // none of the five digest-pinned images and every copilot session died on
  // "Cannot find module". The shim resolves its own entrypoint and works on all
  // of them, and on the daax-agents:local fallback (store `global/5`).
  // Uses start-of-string anchor followed by whitespace or end-of-string to avoid matching "copilot" as part of longer words like "copilot-test"
  if (/^copilot(?:\s|$)/.test(command)) {
    return command.replace(
      /^copilot(?=\s|$)/,
      "/home/vscode/.local/share/pnpm/copilot",
    );
  }

  // For gemini command, use full path (pnpm-installed)
  // Uses start-of-string anchor followed by whitespace or end-of-string to avoid matching "gemini" as part of longer words like "gemini-test"
  if (/^gemini(?:\s|$)/.test(command)) {
    return command.replace(
      /^gemini(?=\s|$)/,
      "/home/vscode/.local/share/pnpm/gemini",
    );
  }

  // For codex command, use full path (pnpm-installed)
  // Uses start-of-string anchor followed by whitespace or end-of-string to avoid matching "codex" as part of longer words like "codex-test"
  if (/^codex(?:\s|$)/.test(command)) {
    return command.replace(
      /^codex(?=\s|$)/,
      "/home/vscode/.local/share/pnpm/codex",
    );
  }

  return command;
}

/**
 * Schedule command execution after shell initialization.
 * Returns the timeout handle so it can be cleared if needed.
 */
export function scheduleCommand(
  command: string,
  sessionId: string,
  ptyProcess: IPty,
  ws: WebSocket,
  target: CommandTarget,
): NodeJS.Timeout {
  // Track command execution to prevent duplicates (e.g., from React Strict Mode double-mount).
  // The commandSent guard protects against a specific edge case: if we later add reconnection
  // logic that re-registers the timeout, or if clearTimeout fails silently and the callback
  // fires anyway. While currently single-fire, this pattern costs nothing and prevents
  // hard-to-debug duplicate command execution if the code evolves.
  let commandSent = false;

  const commandTimeout = setTimeout(() => {
    // Guard against duplicate execution and check session/WebSocket still valid
    if (commandSent) {
      console.log(
        `[terminal] Session ${sessionId}: command already sent, skipping duplicate`,
      );
      return;
    }
    if (!hasSession(sessionId)) {
      console.log(
        `[terminal] Session ${sessionId}: session no longer exists, skipping command`,
      );
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) {
      console.log(
        `[terminal] Session ${sessionId}: WebSocket not open (state=${ws.readyState}), skipping command`,
      );
      return;
    }

    commandSent = true;
    console.log(`[terminal] Session ${sessionId}: Running command: ${command}`);

    const fullCommand = buildFullCommand(command, target);
    ptyProcess.write(fullCommand + "\r");
  }, 1000); // Increased delay for shell initialization

  return commandTimeout;
}
