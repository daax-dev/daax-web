/**
 * deploy-local.sh re-runs itself under sudo, which passes on only the variables
 * named in --preserve-env. Every variable the deploy compose file reads must
 * survive that: a lost required one stops the deploy, and a lost optional one
 * silently deploys the default (#543).
 *
 * `migrate-daax` runs here up to `docker compose up`, whose environment is what
 * the tests look at. Everything it calls on the host is a stub. The script puts
 * the system directories first on PATH, so a stub there would lose to the real
 * sudo; a copy runs instead, with the stubs put first.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repo = resolve(__dirname, "../..");
const composeFile = join(repo, "deploy/docker-compose.yml");

/** Every variable the compose file reads; `$${…}` belongs to a container. */
const readByCompose = [
  ...new Set(
    [
      ...readFileSync(composeFile, "utf8")
        .replace(/^\s*#.*$/gm, "")
        .matchAll(/(?<!\$)\$\{(\w+)/g),
    ].map((m) => m[1]),
  ),
];

/** Computed on the host by the elevated script, whatever the caller had. */
const COMPUTED = ["DOCKER_GID", "HOSTNAME"];

/** Given a value by the script itself when the caller has none. */
const DEFAULTED = [
  ...COMPUTED,
  "BUILD_TIME",
  "CLAUDE_CONFIG_PATH",
  "CLAUDE_CONTAINER_IMAGE",
  "CLAWD_GATEWAY_TOKEN",
  "CLAWD_GATEWAY_URL",
  "CODE_SERVER_URL",
  "DAAX_ENV_FILE",
  "DAAX_NETWORK",
  "DAAX_WORKSPACE",
  "GITHUB_DAAX",
  "GIT_SHA",
  "HOME_MCP_JSON_PATH",
  "TERMINAL_WS_URL",
  "VERSION",
];

let root: string;
let required: Record<string, string>;

function replaceOnce(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-local-sudo-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  mkdirSync(join(root, "deploy"));
  copyFileSync(composeFile, join(root, "deploy/docker-compose.yml"));
  writeFileSync(join(root, "file"), "{}");
  required = {
    CLAUDE_CONFIG_PATH: join(root, "file"),
    DAAX_WORKSPACE: root,
    DAAX_PG_PASSWORD: "secret-pg",
    DAAX_PROXY_SECRET: "secret-proxy",
    DAAX_WS_TOKEN_SECRET: "secret-ws",
    PROVENANCE_API_TOKEN: "secret-provenance",
  };

  const stub = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, {
      mode: 0o755,
    });
  // Like sudo: a clean environment plus the named variables that are set.
  stub(
    "sudo",
    `printf '%s\\n' "$@" > "${root}/sudo-args"
kept=(ELEVATED=1 HOME="${root}" PATH=/usr/bin:/bin)
for a; do
  shift
  case "$a" in --preserve-env=*) names="\${a#*=}" ;; --) break ;; esac
done
for n in \${names//,/ }; do [ -z "\${!n+x}" ] || kept+=("$n=\${!n}"); done
exec env -i "\${kept[@]}" bash "$@"`,
  );
  stub(
    "docker",
    `case "$*" in
  "compose "*" up "*) env -0 > "${root}/compose-env" ;;
  "volume inspect"*) exit 1 ;;
esac`,
  );
  // A snap daemon with a daax container, whose one volume has no data to copy.
  stub("systemctl", `[ "$1" != show ] || echo 1`);
  stub(
    "nsenter",
    `case "$*" in *" ps "*) echo id ;; *" inspect "*) echo vol ;; esac`,
  );
  stub("getent", "echo docker:x:999:");
  stub("rsync", "exit 1");

  let script = readFileSync(join(repo, "deploy-local.sh"), "utf8");
  script = replaceOnce(
    script,
    '\nPATH="/usr/local/sbin:',
    `\nPATH="${bin}:/usr/local/sbin:`,
  );
  // The stub sudo does not make anyone root.
  script = replaceOnce(
    script,
    "if [[ $EUID -ne 0 ]]; then\n",
    'if [[ -z "${ELEVATED:-}" ]]; then\n',
  );
  script = replaceOnce(
    script,
    '[[ $EUID -eq 0 ]] || die "snap_docker',
    'true || die "snap_docker',
  );
  writeFileSync(join(root, "deploy-local.sh"), script);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The environment `docker compose up` ran with. */
function deploy(env: Record<string, string>): Map<string, string> {
  const run = spawnSync(
    "bash",
    [join(root, "deploy-local.sh"), "migrate-daax"],
    {
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: "/usr/bin:/bin", HOME: root, ...env },
    },
  );
  expect(run.status, run.stdout + run.stderr).toBe(0);
  return new Map(
    readFileSync(join(root, "compose-env"), "utf8")
      .split("\0")
      .map((line) => {
        const i = line.indexOf("=");
        return [line.slice(0, i), line.slice(i + 1)];
      }),
  );
}

describe("deploy-local.sh across sudo (#543)", () => {
  it("gives docker compose every variable the compose file reads", () => {
    const set: Record<string, string> = {
      ...Object.fromEntries(
        readByCompose
          .filter((name) => !COMPUTED.includes(name))
          .map((name) => [name, `set ${name}`]),
      ),
      ...required,
      DAAX_ENV_FILE: join(root, "file"),
      HOME_MCP_JSON_PATH: join(root, "file"),
    };
    expect(Object.keys(set)).toEqual(
      expect.arrayContaining([
        "AGENTVIEW_DAEMON_URL",
        "DAAX_ADMIN_USERS",
        "PROVENANCE_IMAGE",
      ]),
    );

    const got = deploy(set);

    for (const [name, value] of Object.entries(set))
      expect(got.get(name), name).toBe(value);
  });

  it("leaves a variable that is not set unset, not empty", () => {
    const got = deploy(required);

    for (const name of readByCompose)
      if (!(name in required) && !DEFAULTED.includes(name))
        expect(got.has(name), name).toBe(false);
  });

  it("names the variables to sudo and never gives it a value", () => {
    deploy(required);

    const args = readFileSync(join(root, "sudo-args"), "utf8");
    expect(args).toContain("DAAX_PG_PASSWORD");
    expect(args).not.toContain("secret-");
    expect(args.split("\n")[0]).toMatch(/^--preserve-env=\w+(,\w+)*$/);
  });
});
