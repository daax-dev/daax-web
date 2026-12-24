/**
 * The catalog routes take base images from provenance, or from the local
 * catalog when provenance cannot supply them. A health check that passes is not
 * enough: any service can answer /health (#546).
 *
 * The routes run for real against a local HTTP server. Only the local catalog
 * (Postgres) is a stub.
 */
import {
  createServer,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const LOCAL = {
  id: "local-base",
  name: "Local base",
  category: "os",
  versions: [],
  lastSyncedAt: "2026-01-01T00:00:00.000Z",
};

vi.mock("@/lib/catalog", () => ({
  getAllBases: vi.fn(async () => [LOCAL]),
  getAllFeatures: vi.fn(async () => []),
  getAllBuilds: vi.fn(async () => []),
}));

const IMAGE = {
  id: 1,
  name: "python",
  namespace: "dhi",
  created_at: "2026-02-02T00:00:00Z",
};
const TAG = {
  id: 1,
  name: "3.13",
  digest: "sha256:abc",
  size_bytes: 10,
  critical_count: 0,
  high_count: 0,
  medium_count: 0,
  low_count: 0,
  created_at: "2026-02-02T00:00:00Z",
};
const LIST = "/api/v1/dhi/images";
const TAGS = "/api/v1/dhi/images/python/tags";

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

let server: Server;
let upstream: RequestListener;
let logged: string[];

/** /health answers 200; `list` and `tags` answer the other requests. */
function provenance(list: RequestListener, tags?: RequestListener): void {
  upstream = (req, res) => {
    if (req.url === "/health") return json(res, { status: "ok" });
    if (req.url === LIST) return list(req, res);
    if (req.url === TAGS && tags) return tags(req, res);
    json(res, { error: "not found" }, 404);
  };
}

beforeEach(async () => {
  server = createServer((req, res) => upstream(req, res));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv("PROVENANCE_API_URL", `http://127.0.0.1:${port}`);
  vi.resetModules();

  logged = [];
  for (const level of ["log", "warn", "error"] as const)
    vi.spyOn(console, level).mockImplementation((...args) => {
      logged.push(args.map(String).join(" "));
    });
  // The real deadlines, only shorter.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    timeout(Math.min(ms, 100)),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});

async function get(route: "bases" | "dashboard/stats") {
  const { GET } =
    route === "bases"
      ? await import("@/app/api/catalog/bases/route")
      : await import("@/app/api/catalog/dashboard/stats/route");
  const response = await GET();
  return { status: response.status, body: await response.json() };
}

const failures: [string, RequestListener, RegExp][] = [
  ["answers 404", (_, res) => json(res, { error: "x" }, 404), /404/],
  ["answers 500", (_, res) => json(res, { items: [IMAGE] }, 500), /500/],
  ["never answers", () => {}, /timed out/],
  [
    "stops in the middle of the body",
    (_, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"items":[');
    },
    /timed out/,
  ],
  ["drops the connection", (req) => req.socket.destroy(), /could not be/],
  ["is not JSON", (_, res) => res.end("<html>marker-body</html>"), /not valid/],
  ["is null", (_, res) => json(res, null), /not valid/],
  ["is a bare array", (_, res) => json(res, [IMAGE]), /not valid/],
  ["has no items", (_, res) => json(res, { status: "ok" }), /not valid/],
  [
    "has items of another shape",
    (_, res) => json(res, { items: [{ id: 1 }] }),
    /not valid/,
  ],
  [
    "has an image with last_updated of the wrong type",
    (_, res) => json(res, { items: [{ ...IMAGE, last_updated: 5 }] }),
    /not valid/,
  ],
  [
    "has a null item",
    (_, res) => json(res, { items: [IMAGE, null] }),
    /not valid/,
  ],
];

describe("catalog routes when provenance is healthy but its image list fails (#546)", () => {
  it.each(failures)(
    "bases: uses the local catalog when the list %s",
    async (_name, list, reason) => {
      provenance(list);

      const { status, body } = await get("bases");

      expect(status).toBe(200);
      expect(body).toMatchObject({ bases: [LOCAL], total: 1, source: "local" });
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatch(reason);
      expect(logged[0]).not.toContain("\n");
      expect(logged[0]).not.toContain("marker-body");
    },
    3000,
  );

  it.each(failures)(
    "dashboard: uses the local catalog when the list %s",
    async (_name, list, reason) => {
      provenance(list);

      const { status, body } = await get("dashboard/stats");

      expect(status).toBe(200);
      expect(body.catalog.base_images).toMatchObject({
        total: 1,
        source: "local",
      });
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatch(reason);
    },
    3000,
  );
});

describe("catalog routes: where the base images come from (#546)", () => {
  it("returns provenance's images when it works", async () => {
    provenance(
      (_, res) => json(res, { items: [IMAGE] }),
      (_, res) => json(res, { items: [TAG] }),
    );

    const { body } = await get("bases");
    expect(body).toMatchObject({ total: 1, source: "provenance" });
    expect(body.bases[0]).toMatchObject({
      id: "python",
      versions: [{ tag: "3.13", digest: "sha256:abc" }],
    });

    const stats = (await get("dashboard/stats")).body;
    expect(stats.catalog.base_images.source).toBe("provenance");
    expect(logged).toEqual([]);
  });

  it("takes an empty list from provenance as its answer", async () => {
    provenance((_, res) => json(res, { items: [] }));

    expect((await get("bases")).body).toMatchObject({
      bases: [],
      total: 0,
      source: "provenance",
    });
  });

  it.each<[string, RequestListener]>([
    ["never answers", () => {}],
    ["has the wrong shape", (_, res) => json(res, { items: "none" })],
    ...[
      { size_bytes: undefined },
      { size_bytes: "10" },
      { created_at: undefined },
      { last_pushed: 5 },
      { high_count: null },
    ].map((change): [string, RequestListener] => [
      `has a tag with ${Object.keys(change)[0]} ${typeof Object.values(change)[0]}`,
      (_, res) => json(res, { items: [TAG, { ...TAG, ...change }] }),
    ]),
  ])(
    "keeps provenance's images without versions when a tag list %s",
    async (_name, tags) => {
      provenance((_, res) => json(res, { items: [IMAGE] }), tags);

      const { status, body } = await get("bases");

      expect(status).toBe(200);
      expect(body.source).toBe("provenance");
      expect(body.bases[0]).toMatchObject({ id: "python", versions: [] });
    },
    3000,
  );

  it("uses the local catalog when the health check fails", async () => {
    upstream = (_, res) => json(res, {}, 503);

    expect((await get("bases")).body.source).toBe("local");
    expect(logged).toHaveLength(1);
  });

  it("does not log a password in the server address", async () => {
    vi.stubEnv("PROVENANCE_API_URL", "http://user:secret-pw@127.0.0.1:1");
    vi.resetModules();

    expect((await get("bases")).body.source).toBe("local");
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("secret-pw");
  });
});
