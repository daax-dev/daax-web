import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

/**
 * Regression guard for #539: production dependencies shipped with fixable HIGH
 * advisories because PR CI only reported them.
 *
 * The lockfile check exists because the Trivy lockfile scan is not enough on its
 * own: it reads only the hoisted copy of a package, so a second, nested copy
 * (gray-matter's own js-yaml, glob's own brace-expansion) goes unreported.
 */

const repoRoot = resolve(__dirname, "../..");
const read = (path: string) => readFileSync(resolve(repoRoot, path), "utf8");

const numbers = (version: string) => version.split(".").map(Number);
function atLeast(version: string, floor: string): boolean {
  const [a, b] = [numbers(version), numbers(floor)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/** First release of each major with every known advisory of note fixed. */
const FLOORS: Record<string, string[]> = {
  "@grpc/grpc-js": ["1.14.5"],
  "brace-expansion": ["1.1.20", "2.1.6", "5.0.11"],
  dompurify: ["3.5.0"],
  "es-toolkit": ["1.53.1"],
  "js-yaml": ["3.15.2", "4.3.2"],
  nanoid: ["3.3.18"],
  postcss: ["8.5.18"],
  protobufjs: ["7.6.1"],
  "smol-toml": ["1.7.1"],
  "source-map-js": ["1.2.2"],
  // Above the 8.23.0 that Trivy asks for: 8.23.4 fixes two more remote
  // denial-of-service bugs (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525).
  ws: ["8.23.4"],
};

type Deps = Record<string, string>;
interface Manifest {
  dependencies?: Deps;
  optionalDependencies?: Deps;
  peerDependencies?: Deps;
  optionalPeers?: string[];
}
interface Lockfile {
  workspaces: Record<string, Manifest>;
  packages: Record<string, [string, string, Manifest, string]>;
}

/**
 * `name@version` of every package reachable from the production dependencies,
 * nested copies included. A lockfile key is the install path: `glob/minimatch`
 * is glob's own copy, and a dependency resolves to the nearest enclosing one.
 */
function productionPackages(lock: Lockfile): Set<string> {
  const seen = new Set<string>();
  const visit = (path: string[], manifest: Manifest) => {
    const names = Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    }).filter((name) => !manifest.optionalPeers?.includes(name));
    for (const name of names) {
      for (let depth = path.length; depth >= 0; depth--) {
        const found = [...path.slice(0, depth), name];
        const key = found.join("/");
        if (!lock.packages[key]) continue;
        if (!seen.has(key)) {
          seen.add(key);
          visit(found, lock.packages[key][2]);
        }
        break;
      }
    }
  };
  visit([], lock.workspaces[""]);
  return new Set([...seen].map((key) => lock.packages[key][0]));
}

describe("production dependencies carry no fixable HIGH advisory (#539)", () => {
  // bun.lock is JSON with trailing commas.
  const lock = JSON.parse(
    read("bun.lock").replace(/,(\s*[}\]])/g, "$1"),
  ) as Lockfile;
  const production = [...productionPackages(lock)];

  it("the installed ws is 8.23.0 or later", () => {
    const { version } = JSON.parse(read("node_modules/ws/package.json"));
    expect(atLeast(version, "8.23.0"), `ws ${version}`).toBe(true);
  });

  it("follows nested production copies and leaves out dev dependencies", () => {
    const names = production.map((id) => id.slice(0, id.lastIndexOf("@")));
    // js-yaml 4 is ours; js-yaml 3 is gray-matter's own.
    expect(names.filter((name) => name === "js-yaml")).toHaveLength(2);
    expect(names).not.toContain("vitest");
    expect(names).not.toContain("eslint");
  });

  it.each(Object.entries(FLOORS))(
    "every production copy of %s in bun.lock is a fixed version",
    (name, floors) => {
      const versions = production
        .filter((id) => id.startsWith(`${name}@`))
        .map((id) => id.slice(name.length + 1));
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        const floor = floors.find((f) => numbers(f)[0] === numbers(version)[0]);
        expect(
          floor,
          `${name} ${version}: no floor for this major`,
        ).toBeTruthy();
        expect(atLeast(version, floor!), `${name} ${version}`).toBe(true);
      }
    },
  );
});

interface Step {
  uses?: string;
  if?: unknown;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
}

describe("PR CI blocks on fixable HIGH advisories (#539)", () => {
  const ci = parse(read(".github/workflows/ci.yml")) as {
    jobs: Record<
      string,
      { steps?: Step[]; if?: unknown; "continue-on-error"?: unknown }
    >;
  };

  it("the lockfile scan fails on HIGH and CRITICAL", () => {
    const scans = Object.values(ci.jobs).flatMap((job) =>
      (job.steps ?? [])
        .filter(
          (step) =>
            step.uses?.startsWith("aquasecurity/trivy-action@") &&
            step.with?.["scan-type"] === "fs",
        )
        .map((step) => ({ job, step })),
    );
    const severities = new Set<string>();
    for (const { job, step } of scans) {
      expect(step.with).toMatchObject({
        "scan-ref": ".",
        "ignore-unfixed": true,
        "exit-code": "1",
      });
      for (const part of [job, step]) {
        expect(part.if).toBeUndefined();
        expect(part["continue-on-error"]).toBeUndefined();
      }
      for (const s of String(step.with?.severity).split(",")) severities.add(s);
    }
    expect([...severities].sort()).toEqual(["CRITICAL", "HIGH"]);
  });
});
