import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { parse } from "yaml";
import { legacyCredentialsOwner } from "@/server/docker/auth-paths";

/**
 * Regression guard for #538: settings the code reads must reach the container
 * whose process reads them.
 *
 * The terminal plane read DAAX_ADMIN_USERS / DAAX_LEGACY_CREDENTIALS_OWNER and
 * the web plane read DAAX_MCP_ALLOWED_HOSTS, but no compose file passed them to
 * those services, so each setting was silently ignored in container mode.
 *
 * Which process reads a variable is derived from the import graph of that
 * process's entry points, so a new read is checked without editing this file.
 */

const repoRoot = resolve(__dirname, "../..");

interface Compose {
  services: Record<string, { environment?: string[] }>;
}
const compose = (file: string) =>
  parse(readFileSync(join(repoRoot, file), "utf8")) as Compose;
const deploy = compose("deploy/docker-compose.yml");
const local = compose("docker-compose.yml");

/** Expand compose's `${NAME}`, `${NAME:-default}`, `${NAME:?err}`, `${NAME:+alt}`; not nested ones. */
function interpolate(value: string, host: Record<string, string>): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([-?+])([^{}]*))?\}/g,
    (_, name: string, op?: string, arg = "") => {
      const v = host[name] ?? "";
      if (op === "+") return v ? arg : "";
      if (v) return v;
      if (op === "?") throw new Error(`${name} is required: ${arg}`);
      return op === "-" ? arg : "";
    },
  );
}

/** A service's `environment` entries as unexpanded NAME → value. */
function rawEnv(doc: Compose, service: string): Record<string, string> {
  return Object.fromEntries(
    (doc.services[service].environment ?? []).map((entry) => {
      const at = entry.indexOf("=");
      return [entry.slice(0, at), entry.slice(at + 1)];
    }),
  );
}

const REQUIRED = {
  DAAX_REQUIRE_AUTH: "1",
  DAAX_WS_TOKEN_SECRET: "test-ws",
  DAAX_PROXY_SECRET: "test-proxy",
  DAAX_PG_PASSWORD: "test-pg",
  DAAX_WORKSPACE: "/srv/prj",
};

/** The environment a service starts with, given the operator's settings. */
function rendered(
  doc: Compose,
  service: string,
  settings: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(rawEnv(doc, service)).map(([name, value]) => [
      name,
      interpolate(value, { ...REQUIRED, ...settings }),
    ]),
  );
}

// ---- which source files each process loads ---------------------------------

const SOURCE = /\.(ts|tsx|js|mjs)$/;

function filesUnder(dir: string): string[] {
  return readdirSync(join(repoRoot, dir), { withFileTypes: true }).flatMap(
    (e) => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return filesUnder(path);
      return SOURCE.test(e.name) ? [join(repoRoot, path)] : [];
    },
  );
}

function resolveImport(from: string, spec: string): string | null {
  const base = spec.startsWith("@/")
    ? join(repoRoot, spec.slice(2))
    : spec.startsWith(".")
      ? resolve(dirname(from), spec)
      : null;
  if (!base) return null; // a package
  return (
    [
      base,
      ...[".ts", ".tsx", ".js", ".mjs"].map((ext) => base + ext),
      ...["index.ts", "index.tsx", "index.js"].map((f) => join(base, f)),
    ].find((p) => SOURCE.test(p) && existsSync(p) && statSync(p).isFile()) ??
    null
  );
}

/** Every repo file reachable from `entries` by static or dynamic import. */
function loadedBy(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"));
    for (const { fileName } of importedFiles) {
      const target = resolveImport(file, fileName);
      if (target) queue.push(target);
    }
  }
  return seen;
}

const DAAX_NAME = /^DAAX_[A-Z0-9_]*[A-Z0-9]$/;

/**
 * DAAX_* names used in code: `env.DAAX_X`, `env["DAAX_X"]`, or a name passed to
 * a helper as a string. Comments and prose inside strings do not count.
 */
function daaxNames(files: Iterable<string>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (!text.includes("DAAX_")) continue;
    const names = new Set<string>();
    const visit = (node: ts.Node) => {
      const name =
        ts.isStringLiteralLike(node) ||
        (ts.isIdentifier(node) &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node) ||
        (ts.isIdentifier(node) && ts.isBindingElement(node.parent))
          ? node.text
          : "";
      if (DAAX_NAME.test(name)) names.add(name);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
    for (const name of names) {
      found.set(name, [...(found.get(name) ?? []), relative(repoRoot, file)]);
    }
  }
  return found;
}

/** Deploy services running daax code, with the files each one loads. */
const PLANES = {
  daax: loadedBy([
    ...filesUnder("app"),
    join(repoRoot, "instrumentation.ts"),
    join(repoRoot, "middleware.ts"),
  ]),
  terminal: loadedBy([join(repoRoot, "server/terminal-server.ts")]),
};
type Plane = keyof typeof PLANES;
const PLANE_NAMES = Object.keys(PLANES) as Plane[];

const servicesLoading = (file: string) =>
  PLANE_NAMES.filter((p) => PLANES[p].has(join(repoRoot, file)));

/**
 * DAAX_* variables a deploy service reads but does not receive, and why.
 * "Gap" marks a setting an operator might want and cannot set through compose:
 * known, older than #536, and not fixed by it.
 */
const explain = (groups: [reason: string, names: string[]][]) =>
  Object.fromEntries(
    groups.flatMap(([reason, names]) => names.map((n) => [n, reason])),
  );

const SUBSTRATE: [string, string[]] = [
  "Opt-in backend that no fleet target enables (deploy/env/README.md)",
  [
    "DAAX_SUBSTRATE_ENABLED",
    "DAAX_SUBSTRATE_ATESPACE",
    "DAAX_SUBSTRATE_KUBECONFIG",
    "DAAX_SUBSTRATE_IN_CLUSTER",
    "DAAX_SUBSTRATE_TRANSPORT",
    "DAAX_SUBSTRATE_LLM_HOST",
    "DAAX_SUBSTRATE_LLM_PORT",
    "DAAX_SUBSTRATE_DEFAULT_CLASS",
    "DAAX_SUBSTRATE_WATCHTOWER_HOOK_URL",
    "DAAX_SUBSTRATE_GATEWAY_NAMESPACE",
    "DAAX_SUBSTRATE_GATEWAY_SECRET",
    "DAAX_SUBSTRATE_GATEWAY_DEPLOYMENT",
    "DAAX_SUBSTRATE_KUBECTL_BIN",
    "DAAX_SUBSTRATE_ATE_BIN",
    "DAAX_SUBSTRATE_KUBE_CONTEXT",
    "DAAX_SUBSTRATE_TOKEN_FILE",
    "DAAX_SUBSTRATE_ENDPOINT",
    "DAAX_SUBSTRATE_TEMPLATES_FILE",
  ],
];
const EXTRA_ORIGINS: [string, string[]] = [
  "Gap, documented in deploy/env/README.md: only host-mode daax sets it",
  ["DAAX_EXTRA_ALLOWED_ORIGINS"],
];
const WORKTREE_OWNERS: [string, string[]] = [
  "Test seam: the default is on the daax-recordings volume both planes mount",
  ["DAAX_WORKTREE_OWNERS_FILE"],
];

const NOT_PASSED: Record<Plane, Record<string, string>> = {
  daax: explain([
    SUBSTRATE,
    EXTRA_ORIGINS,
    WORKTREE_OWNERS,
    [
      "The workspace is mounted at /workspace, the fallback when this is unset",
      ["DAAX_WORKSPACE", "DAAX_BASE_PATH", "DAAX_DEFAULT_BASE_PATH"],
    ],
    [
      "Rollback switch that weakens the API guard: unset means enforced",
      ["DAAX_API_GUARD"],
    ],
    [
      "The defaults are the header names this deploy's Traefik sends",
      [
        "DAAX_AUTH_USER_HEADER",
        "DAAX_AUTH_USERNAME_HEADER",
        "DAAX_AUTH_DISPLAYNAME_HEADER",
        "DAAX_AUTH_EMAIL_HEADER",
        "DAAX_AUTH_GROUPS_HEADER",
        "DAAX_AUTH_PROXY_SECRET_HEADER",
      ],
    ],
    [
      "Postgres is the compose service on daax-net: no TLS, default timeout",
      [
        "DAAX_DB_SSL",
        "DAAX_DB_SSL_REJECT_UNAUTHORIZED",
        "DAAX_DB_CONNECT_TIMEOUT_MS",
      ],
    ],
    [
      "code-server is its own compose service; unset keeps started ones on loopback",
      ["DAAX_CODE_SERVER_BIND"],
    ],
    [
      "Optional Build-page details and limits (docs/version-sbom.md)",
      [
        "DAAX_SYFT_IMAGE",
        "DAAX_SBOM_DIR",
        "DAAX_SBOM_MAX_BYTES",
        "DAAX_IMAGE_SBOM_MAX_BYTES",
        "DAAX_IMAGE_SBOM_MAX_CONCURRENCY",
        "DAAX_IMAGE_SBOM_CACHE_MAX",
        "DAAX_IMAGE_REGISTRY",
        "DAAX_IMAGE",
        "DAAX_IMAGE_TAG",
        "DAAX_RUNTIME_BASE_IMAGE",
        "DAAX_CODE_SERVER_IMAGE",
        "DAAX_CONTAINER_ID",
        "DAAX_BUILD_STACK_MAX",
      ],
    ],
    [
      "Gap: identity-provider groups cannot be mapped to roles; unset maps none",
      ["DAAX_GROUP_ROLE_MAP"],
    ],
    [
      "Gap: the DB console cannot be enabled; unset admits nobody",
      ["DAAX_SUPERADMIN_USERS", "DAAX_DB_CONSOLE_WRITES"],
    ],
  ]),
  terminal: explain([
    SUBSTRATE,
    EXTRA_ORIGINS,
    WORKTREE_OWNERS,
    [
      "Gap: this plane verifies tickets, so rotating the secret refuses any minted just before",
      ["DAAX_WS_TOKEN_SECRET_PREVIOUS"],
    ],
    [
      "Host mode only: containers run the agent image's own CLIs",
      ["DAAX_HOST_CLAUDE_BIN", "DAAX_HOST_CODEX_BIN"],
    ],
    ["Tuning, safe default", ["DAAX_ATTENTION_UPSTREAM_TIMEOUT_MS"]],
  ]),
};

const ADMIN = "0a209463-2b79-4459-9df8-a45fbf9159ba";
const OTHER = "62d9d61c-cae1-49d0-aa94-ff34091199b7";

describe("#538: the import graph covers both planes", () => {
  it("finds the code the assertions below depend on", () => {
    expect(servicesLoading("server/docker/auth-paths.ts")).toContain(
      "terminal",
    );
    expect(servicesLoading("lib/ssrf-guard.ts")).toContain("daax");
  });
});

describe("#538: the credential owner reaches the containers", () => {
  const VARS = ["DAAX_ADMIN_USERS", "DAAX_LEGACY_CREDENTIALS_OWNER"];

  it.each(["terminal", "daax"])("deploy: %s receives both variables", (svc) => {
    expect(Object.keys(rawEnv(deploy, svc))).toEqual(
      expect.arrayContaining(VARS),
    );
  });

  it("local: the single daax service receives both variables", () => {
    expect(Object.keys(rawEnv(local, "daax"))).toEqual(
      expect.arrayContaining(VARS),
    );
  });

  it.each([
    ["deploy", deploy, "terminal"],
    ["local", local, "daax"],
  ] as const)(
    "%s: legacyCredentialsOwner() resolves the configured admin",
    (_, doc, svc) => {
      const users = `${ADMIN} admin@example.com admin`;
      expect(
        legacyCredentialsOwner(rendered(doc, svc, { DAAX_ADMIN_USERS: users })),
      ).toBe(ADMIN);
      expect(
        legacyCredentialsOwner(
          rendered(doc, svc, {
            DAAX_ADMIN_USERS: users,
            DAAX_LEGACY_CREDENTIALS_OWNER: OTHER,
          }),
        ),
      ).toBe(OTHER);
      expect(legacyCredentialsOwner(rendered(doc, svc, {}))).toBeNull();
    },
  );
});

describe("#538: the MCP allow-list reaches every service using the guard", () => {
  const settings = { DAAX_MCP_ALLOWED_HOSTS: "mcp.internal,100.64.0.7" };

  it("deploy: each service that loads lib/ssrf-guard.ts", () => {
    for (const svc of servicesLoading("lib/ssrf-guard.ts")) {
      expect(rendered(deploy, svc, settings), svc).toMatchObject(settings);
    }
  });

  it("local: the single daax service", () => {
    expect(rendered(local, "daax", settings)).toMatchObject(settings);
  });

  it("stays empty by default, so the guard blocks private addresses", () => {
    expect(rendered(deploy, "daax", {}).DAAX_MCP_ALLOWED_HOSTS).toBe("");
    expect(rendered(local, "daax", {}).DAAX_MCP_ALLOWED_HOSTS).toBe("");
  });
});

describe("#538: both planes start agent containers from the same image", () => {
  it.each(["CLAUDE_CONTAINER_IMAGE", "DAAX_AGENT_IMAGE_OVERRIDE"])(
    "deploy: %s",
    (name) => {
      const settings = { [name]: "example/agents:pinned" };
      for (const svc of servicesLoading("server/config/constants.ts")) {
        expect(rendered(deploy, svc, settings), svc).toMatchObject(settings);
      }
    },
  );
});

describe("#538: every DAAX_* variable a service reads is passed or explained", () => {
  it.each(PLANE_NAMES)("deploy: %s", (plane) => {
    const passed = rawEnv(deploy, plane);
    const missing = [...daaxNames(PLANES[plane])]
      .filter(([name]) => !(name in passed) && !(name in NOT_PASSED[plane]))
      .map(([name, files]) => `${name} (${files.join(", ")})`);
    expect(missing).toEqual([]);
  });

  it.each(PLANE_NAMES)("no stale explanation: %s", (plane) => {
    const read = daaxNames(PLANES[plane]);
    const passed = rawEnv(deploy, plane);
    const stale = Object.keys(NOT_PASSED[plane]).filter(
      (name) => !read.has(name) || name in passed,
    );
    expect(stale).toEqual([]);
  });
});
