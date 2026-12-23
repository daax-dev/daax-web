import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Whether the container marker files exist, as the code under test sees them,
// so the suite behaves the same on a host and inside a CI container.
const marker = vi.hoisted(() => ({ present: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const seen: typeof actual.existsSync = (path) =>
    path === "/.dockerenv" || path === "/run/.containerenv"
      ? path === marker.present
      : actual.existsSync(path);
  return {
    ...actual,
    existsSync: seen,
    default: { ...actual, existsSync: seen },
  };
});

import { SIGNAL_COMMANDS, collectSignals } from "@/lib/workers/signals";

beforeEach(() => {
  marker.present = "";
  vi.stubEnv("HOST_WORKSPACE_PATH", "");
});

const repo = mkdtempSync(join(tmpdir(), "daax-signals-"));
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "README.md"), "hello\n");
git("add", "README.md");
git(
  "-c",
  "user.name=Signal Tester",
  "-c",
  "user.email=t@example.com",
  "-c",
  "commit.gpgsign=false",
  "commit",
  "-q",
  "-m",
  "initial commit for signals",
);
writeFileSync(join(repo, "dirty.txt"), "x\n");

// Only what git/gh need to run; no GH token, so gh reports unavailable/none.
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: repo,
};

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(repo, { recursive: true, force: true });
});

function sections(out: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const block of out.split("\n\n### ")) {
    const body = block.replace(/^### /, "");
    const nl = body.indexOf("\n");
    map[body.slice(0, nl)] = body.slice(nl + 1);
  }
  return map;
}

describe("SIGNAL_COMMANDS", () => {
  it("are fixed read-only git/gh invocations", () => {
    expect(SIGNAL_COMMANDS.map((c) => c.command)).toEqual([
      "git",
      "git",
      "gh",
      "gh",
    ]);
    for (const c of SIGNAL_COMMANDS) {
      expect(["status", "log", "pr", "run"]).toContain(c.args[0]);
      if (c.command === "gh") expect(c.args[1]).toBe("list");
    }
  });
});

describe("collectSignals", () => {
  it("reports git state from a real repo and one section per command", async () => {
    const out = await collectSignals(repo, env, new AbortController().signal);
    const s = sections(out);
    expect(Object.keys(s)).toEqual([
      "git status (`git status --short --branch`)",
      "recent commits (`git log -15 --date=short --format=%h %ad %an %s`)",
      expect.stringMatching(/^open pull requests \(`gh pr list /),
      expect.stringMatching(/^recent CI runs \(`gh run list /),
    ]);
    const [status, log, prs, runs] = Object.values(s);
    expect(status).toContain("## main");
    expect(status).toContain("?? dirty.txt");
    expect(log).toMatch(/Signal Tester initial commit for signals/);
    // No remote / no gh auth → reported inline, never thrown.
    for (const gh of [prs, runs]) {
      expect(gh.length).toBeGreaterThan(0);
      if (gh.startsWith("(unavailable"))
        expect(gh).toMatch(/^\(unavailable: .+\)$/);
    }
  }, 60_000);

  it("reports failures inline for a non-repo directory", async () => {
    const plain = mkdtempSync(join(tmpdir(), "daax-signals-plain-"));
    try {
      const out = await collectSignals(
        plain,
        env,
        new AbortController().signal,
      );
      const [status, log] = Object.values(sections(out));
      expect(status).toMatch(/^\(unavailable: .*not a git repository/i);
      expect(log).toMatch(/^\(unavailable: /);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  }, 60_000);

  it("never throws: missing cwd, empty PATH, and an aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    for (const [cwd, e, signal] of [
      [join(repo, "does-not-exist"), env, new AbortController().signal],
      [repo, { PATH: "/nonexistent" }, new AbortController().signal],
      [repo, env, controller.signal],
    ] as const) {
      const out = await collectSignals(cwd, e, signal);
      const bodies = Object.values(sections(out));
      expect(bodies).toHaveLength(4);
      for (const b of bodies) expect(b).toMatch(/^\(unavailable: /);
    }
  }, 60_000);
});

describe("collectSignals when daax runs in a container", () => {
  // Programs named by the repository's settings, and the git/gh programs
  // themselves, each leave a file behind when they run.
  const box = mkdtempSync(join(tmpdir(), "daax-signals-box-"));
  const bin = join(box, "bin");
  const ran = (name: string) => existsSync(join(box, `ran-${name}`));
  const touch = (name: string) => `touch '${join(box, `ran-${name}`)}'`;

  mkdirSync(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n${touch("git")}\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${touch("gh")}\necho '[]'\n`, {
    mode: 0o755,
  });
  const boxEnv = { ...env, PATH: `${bin}:${env.PATH}` };

  const project = join(box, "project");
  mkdirSync(project);
  const inProject = (...args: string[]) =>
    execFileSync(realGit, args, { cwd: project, stdio: "ignore" });
  inProject("init", "-q", "-b", "main");
  inProject("config", "core.fsmonitor", `${touch("setting")}; false`);

  afterAll(() => rmSync(box, { recursive: true, force: true }));
  beforeEach(() => {
    for (const n of ["git", "gh", "setting"])
      rmSync(join(box, `ran-${n}`), { force: true });
  });

  it("control: on a host the markers do record what runs", async () => {
    await collectSignals(project, boxEnv, new AbortController().signal);
    expect([ran("git"), ran("gh"), ran("setting")]).toEqual([true, true, true]);
  }, 60_000);

  it.each([
    ["HOST_WORKSPACE_PATH is set", "/srv/prj", ""],
    ["/.dockerenv exists", "", "/.dockerenv"],
    ["/run/.containerenv exists", "", "/run/.containerenv"],
  ])(
    "runs nothing in the workspace and says so: %s",
    async (_, hostPath, file) => {
      vi.stubEnv("HOST_WORKSPACE_PATH", hostPath);
      marker.present = file;
      const out = await collectSignals(
        project,
        boxEnv,
        new AbortController().signal,
      );
      expect([ran("git"), ran("gh"), ran("setting")]).toEqual([
        false,
        false,
        false,
      ]);
      const bodies = Object.values(sections(out));
      expect(bodies).toHaveLength(SIGNAL_COMMANDS.length);
      for (const b of bodies) {
        expect(b).toMatch(/^\(not available: /);
        expect(b).not.toMatch(/\(none\)|clean/);
      }
    },
    60_000,
  );
});
