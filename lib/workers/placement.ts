/**
 * Where a worker's agent may run. When daax itself runs in a container, an
 * agent must get a container of its own and never start inside daax's. That
 * rules out the `agent-sdk` engine (always a child of the web process) and the
 * `host` executor. On a host both stay available.
 */

import { existsSync } from "node:fs";
import type { Worker } from "@/types/workers";

/**
 * Any one sign of a container is enough. This is stricter than isHostMode()
 * (lib/host-shell-access.ts), which needs all of them, because here the safe
 * answer when unsure is "container".
 */
export function runsInContainer(): boolean {
  return (
    !!process.env.HOST_WORKSPACE_PATH ||
    existsSync("/.dockerenv") ||
    existsSync("/run/.containerenv")
  );
}

export const AGENT_SDK_REFUSED =
  'engine "agent-sdk" is not available when daax runs in a container; use engine "claude-cli" or "codex-cli"';
export const HOST_EXECUTOR_REFUSED =
  'executor "host" is not available when daax runs in a container; use executor "auto" or "container"';

/** Why this engine/executor choice is refused here, or null when it is allowed. */
export function placementError(
  worker: Partial<Pick<Worker, "engine" | "executor">>,
): string | null {
  if (!runsInContainer()) return null;
  if (worker.engine === "agent-sdk") return AGENT_SDK_REFUSED;
  if (worker.executor === "host") return HOST_EXECUTOR_REFUSED;
  return null;
}
