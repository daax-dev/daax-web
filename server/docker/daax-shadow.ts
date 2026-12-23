/**
 * `<workspace>/.daax` holds every tenant's saved agent login. A container that
 * mounts the workspace gets an empty tmpfs over that directory, so nothing in
 * it can be read there. Shared by interactive agent containers
 * (server/backends/container.ts) and digital workers (lib/workers/cli-runner.ts).
 */
export function daaxShadowArgs(containerPath: string): string[] {
  return ["--mount", `type=tmpfs,destination=${containerPath}/.daax`];
}
