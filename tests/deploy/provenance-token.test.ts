import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

/**
 * The fleet deploy gives daax and provenance the same service token (#540), and
 * refuses to deploy without one.
 */
const repoRoot = resolve(__dirname, "../..");
const deployDir = resolve(repoRoot, "deploy");
const NAME = "PROVENANCE_API_TOKEN";

/** Compose's `${VAR}`, `${VAR:-default}` and `${VAR:?message}`. */
function render(value: string, env: Record<string, string>): string {
  return value.replace(
    /\$\{(\w+)(?::([-?])([^}]*))?\}/g,
    (_, name: string, op?: string, rest = "") => {
      if (env[name]) return env[name];
      if (op === "?") throw new Error(`${name}: ${rest}`);
      return op === "-" ? rest : "";
    },
  );
}

const { services } = parse(
  readFileSync(resolve(deployDir, "docker-compose.yml"), "utf8"),
) as { services: Record<string, { environment?: string[] }> };

/** The services given the token, with the value each one receives. */
function received(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(services).flatMap(([service, { environment = [] }]) =>
      environment
        .filter((entry) => entry.startsWith(`${NAME}=`))
        .map((entry) => [service, render(entry.slice(NAME.length + 1), env)]),
    ),
  );
}

describe("PROVENANCE_API_TOKEN in the fleet deploy (#540)", () => {
  it("reaches the daax and provenance services, and no other", () => {
    expect(received({ [NAME]: "tok" })).toEqual({
      daax: "tok",
      provenance: "tok",
    });
  });

  it("is required", () => {
    expect(() => received({})).toThrow(NAME);
  });

  const targets = readdirSync(resolve(deployDir, "env")).filter((f) =>
    f.endsWith(".env"),
  );
  it.each(targets)("%s lists it as a required secret", (file) => {
    const text = readFileSync(resolve(deployDir, "env", file), "utf8");
    const required = /^DAAX_REQUIRED_SECRETS="([^"]*)"$/m.exec(text)?.[1];
    expect(required?.split(" ")).toContain(NAME);
  });
});

describe("PROVENANCE_API_TOKEN in the other launchers (#540)", () => {
  const read = (file: string) => readFileSync(resolve(repoRoot, file), "utf8");

  it("the root compose file passes it on, and starts without it", () => {
    const { services } = parse(read("docker-compose.yml")) as {
      services: { daax: { environment: string[] } };
    };
    const entry = services.daax.environment.find((e) =>
      e.startsWith(`${NAME}=`),
    );
    expect(entry && render(entry, { [NAME]: "tok" })).toBe(`${NAME}=tok`);
    expect(entry && render(entry, {})).toBe(`${NAME}=`);
  });

  // By name: `-e NAME=value` would put the token in the process list.
  it.each(["package.json", "rebuild.sh"])(
    "%s passes it to docker run by name only",
    (file) => {
      const text =
        file === "package.json"
          ? (JSON.parse(read(file)).scripts["docker:run"] as string)
          : read(file);
      expect(text).toMatch(new RegExp(`-e ${NAME}(?=\\s)`));
      expect(text).not.toContain(`${NAME}=`);
    },
  );

  it("deploy-local.sh keeps it across sudo", () => {
    const kept = /--preserve-env=(\S+)/.exec(read("deploy-local.sh"))?.[1];
    expect(kept?.split(",")).toContain(NAME);
  });
});
