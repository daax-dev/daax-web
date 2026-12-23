import { lstatSync } from "node:fs";
import { join } from "node:path";

/**
 * `<workspace>/.daax` holds every tenant's saved agent login. A container that
 * mounts the workspace gets an empty tmpfs over that directory, so nothing in
 * it can be read there. Shared by interactive agent containers
 * (server/backends/container.ts) and digital workers (lib/workers/cli-runner.ts).
 */
export function daaxShadowArgs(containerPath: string): string[] {
  return ["--mount", `type=tmpfs,destination=${containerPath}/.daax`];
}

/**
 * Throw when `<root>/.daax` is a symlink. The shadow covers a path; a link's
 * contents would stay visible at its target. Call before starting a container.
 */
export function assertDaaxDirNotLink(root: string): void {
  const dir = join(root, ".daax");
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`${dir} must be a directory, not a symlink`);
  }
}
