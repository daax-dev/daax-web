/**
 * deploy-local.sh re-runs itself under sudo, which passes on only the variables
 * in its --preserve-env list. Every variable the deploy compose file requires
 * must survive that, or the elevated `docker compose` stops at interpolation
 * (#543).
 *
 * The script puts the system directories first on PATH, so a stub there would
 * lose to the real sudo. A copy runs instead, with the stubs put first.
 */
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const repo = resolve(__dirname, "../..");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-local-sudo-"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function replaceOnce(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

it("keeps every variable the compose file requires across sudo", () => {
  const compose = readFileSync(
    join(repo, "deploy/docker-compose.yml"),
    "utf8",
  ).replace(/^\s*#.*$/gm, "");
  const required = [
    ...new Set([...compose.matchAll(/\$\{(\w+):?\?/g)].map((m) => m[1])),
  ];
  expect(required).toContain("DAAX_PG_PASSWORD");

  const bin = join(root, "bin");
  mkdirSync(bin);
  // Like sudo: a clean environment plus the preserved names. It records that
  // environment and its own arguments, and runs nothing.
  writeFileSync(
    join(bin, "sudo"),
    `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${root}/args"
for a; do case "$a" in --preserve-env=*) names="\${a#*=}" ;; esac; done
kept=()
for n in \${names//,/ }; do [ -z "\${!n+x}" ] || kept+=("$n=\${!n}"); done
env -i "\${kept[@]}" /usr/bin/env -0 > "${root}/env"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  let script = readFileSync(join(repo, "deploy-local.sh"), "utf8");
  script = replaceOnce(
    script,
    '\nPATH="/usr/local/sbin:',
    `\nPATH="${bin}:/usr/local/sbin:`,
  );
  // Elevate even where the tests run as root.
  script = replaceOnce(script, "[[ $EUID -ne 0 ]]", "[[ 1000 -ne 0 ]]");
  const copy = join(root, "deploy-local.sh");
  writeFileSync(copy, script);

  const values = Object.fromEntries(required.map((n) => [n, `value-of-${n}`]));
  const run = spawnSync("bash", [copy, "migrate-daax"], {
    encoding: "utf8",
    env: { NODE_ENV: "test", PATH: "/usr/bin:/bin", HOME: root, ...values },
  });
  expect(run.status, run.stderr).toBe(0);

  const kept = readFileSync(join(root, "env"), "utf8").split("\0");
  for (const [name, value] of Object.entries(values))
    expect(kept).toContain(`${name}=${value}`);
  // By name only: an argument is readable by every local user.
  expect(readFileSync(join(root, "args"), "utf8")).not.toContain("value-of-");
});
