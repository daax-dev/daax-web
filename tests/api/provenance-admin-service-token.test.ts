/**
 * The provenance admin proxies authenticate to provenance with a service token
 * on every write (#540). The upstream here is a real HTTP server, so these
 * assert what goes over the wire, not what was passed to a fetch mock.
 */
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({
  requireRole: vi.fn(async () => ({ authorized: true })),
}));

const TOKEN = "service-token-0123456789abcdef";
const BROWSER_AUTH = "Bearer from-the-browser";

type Handler = (
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) => Promise<Response>;

let server: Server;
let seen: { method?: string; url?: string; headers: IncomingHttpHeaders }[] =
  [];
let respond: (res: ServerResponse) => void;
let routes: Record<string, Record<string, Handler>>;
let logged: () => string;

const json = (status: number, body: unknown) => (res: ServerResponse) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    req.resume();
    req.on("end", () => respond(res));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  // Read when the route modules load.
  vi.stubEnv("PROVENANCE_API_URL", `http://127.0.0.1:${port}`);
  routes = {
    tables:
      (await import("@/app/api/provenance-admin/tables/[...path]/route")) as never,
    actions:
      (await import("@/app/api/provenance-admin/actions/[...path]/route")) as never,
  };
  vi.unstubAllEnvs();
});

afterAll(
  () =>
    new Promise<void>((done, fail) =>
      server.close((e) => (e ? fail(e) : done())),
    ),
);

beforeEach(() => {
  seen = [];
  respond = json(200, { ok: true });
  vi.stubEnv("PROVENANCE_API_TOKEN", TOKEN);
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(
    (level) => vi.spyOn(console, level).mockImplementation(() => {}),
  );
  logged = () =>
    spies
      .flatMap((spy) => spy.mock.calls.flat())
      .map((arg) =>
        arg instanceof Error
          ? `${arg.stack} ${String(arg.cause)}`
          : typeof arg === "string"
            ? arg
            : JSON.stringify(arg),
      )
      .join("\n");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** `path` is as in the request line; Next decodes each segment for the route. */
async function call(route: string, method: string, path = "x/1") {
  const response = await routes[route][method](
    new NextRequest("http://localhost/api/provenance-admin", {
      method,
      body: method === "GET" || method === "DELETE" ? undefined : "{}",
      headers: { Authorization: BROWSER_AUTH },
    }),
    {
      params: Promise.resolve({
        path: path.split("/").map(decodeURIComponent),
      }),
    },
  );
  const text = await response.text();
  const headers = JSON.stringify([...response.headers]);
  return { status: response.status, text, headers };
}

const WRITES = [
  ["tables", "POST"],
  ["tables", "PUT"],
  ["tables", "PATCH"],
  ["tables", "DELETE"],
  ["actions", "POST"],
  ["actions", "PATCH"],
];
const READS = [
  ["tables", "GET"],
  ["actions", "GET"],
];

describe("provenance admin proxies: service token (#540)", () => {
  it("covers every method the routes export", () => {
    const exported = Object.entries(routes).flatMap(([route, module]) =>
      Object.keys(module)
        .filter((name) => /^[A-Z]+$/.test(name))
        .map((method) => `${route} ${method}`),
    );
    expect(exported.sort()).toEqual(
      [...WRITES, ...READS].map((c) => c.join(" ")).sort(),
    );
  });

  it.each(WRITES)("%s %s sends the token", async (route, method) => {
    const { status, text, headers } = await call(route, method);
    expect(status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe(method);
    expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(text + headers + logged()).not.toContain(TOKEN);
  });

  it.each(READS)("%s %s sends no credentials", async (route, method) => {
    expect((await call(route, method)).status).toBe(200);
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it("reads the token on each request", async () => {
    vi.stubEnv("PROVENANCE_API_TOKEN", "rotated");
    await call("tables", "POST");
    expect(seen[0].headers.authorization).toBe("Bearer rotated");
  });

  it.each(WRITES)(
    "%s %s works without a token, and never forwards the browser's",
    async (route, method) => {
      for (const unset of [undefined, "", "  "]) {
        vi.stubEnv("PROVENANCE_API_TOKEN", unset);
        seen = [];
        expect((await call(route, method)).status).toBe(200);
        expect(seen[0].headers.authorization).toBeUndefined();
      }
    },
  );

  it.each([...WRITES, ...READS])(
    "%s %s: an upstream 401 becomes a 502 that names the setting",
    async (route, method) => {
      respond = json(401, { code: "unauthorized", error: "upstream text" });
      const { status, text, headers } = await call(route, method);
      expect(status).toBe(502);
      expect(JSON.parse(text).error).toContain("PROVENANCE_API_TOKEN");
      expect(text + headers + logged()).not.toContain(TOKEN);
    },
  );

  it("passes other upstream errors through", async () => {
    respond = json(404, { error: "no such row" });
    const { status, text } = await call("tables", "DELETE");
    expect(status).toBe(404);
    expect(JSON.parse(text)).toEqual({ error: "no such row" });
  });

  // fetch() quotes an illegal header value in the error it throws.
  it.each(["\n", "\u20ac"])(
    "a token with an illegal character (%j) is not sent or revealed",
    async (illegal) => {
      vi.stubEnv("PROVENANCE_API_TOKEN", `${TOKEN}${illegal}tail`);
      for (const [route, method] of WRITES) {
        const { status, text, headers } = await call(route, method);
        expect(status).toBe(502);
        expect(JSON.parse(text).error).toContain("PROVENANCE_API_TOKEN");
        expect(text + headers + logged()).not.toContain(TOKEN);
      }
      expect(seen).toHaveLength(0);
    },
  );

  it("does not reveal the token when provenance is unreachable", async () => {
    respond = (res) => res.destroy();
    const { status, text, headers } = await call("tables", "POST");
    expect(status).toBe(503);
    expect(text + headers + logged()).not.toContain(TOKEN);
  });
});

describe("provenance admin proxies: path segments (#540)", () => {
  const ESCAPES = [
    "..%2f..%2fbuilds",
    "x/..%2F..%2F..%2Fbuilds",
    "%2e%2E",
    "x/%2E%2e/1",
    "x/.",
    "x/%2e",
    "x/a%2fb",
    "x/a%5cb",
    "x/..%5c..%5cbuilds",
    "x//1",
    "",
  ];
  it.each([...WRITES, ...READS])(
    "%s %s refuses a segment that could change the path",
    async (route, method) => {
      for (const path of ESCAPES) {
        const { status } = await call(route, method, path);
        expect(status, `path "${path}"`).toBe(400);
      }
      expect(seen).toHaveLength(0);
    },
  );

  // Escaped the way Go escapes a path. Provenance's router hands the handler
  // the undecoded text when the request escapes more or less than that, so an
  // id such as "a:b" sent as "a%3Ab" would not be found.
  it.each([
    ["42", "42"],
    [
      "9f1c2d3e-0000-4000-8000-00000000abcd",
      "9f1c2d3e-0000-4000-8000-00000000abcd",
    ],
    ["a%20b", "a%20b"],
    ["sha256:ab@c&d=e+f$g,h;i", "sha256:ab@c&d=e+f$g,h;i"],
    ["a%3Fb%23c", "a%3Fb%23c"],
    ["a%25b", "a%25b"],
    ["%C3%A9", "%C3%A9"],
    ["it's(1)!*", "it%27s%281%29%21%2A"],
    ["a..b", "a..b"],
    // Double encoded: a literal "%2e%2e", not a parent directory.
    ["%252e%252E", "%252e%252E"],
  ])("sends the id %s upstream as %s", async (id, sent) => {
    for (const [route, method] of [...WRITES, ...READS]) {
      seen = [];
      expect((await call(route, method, `x/${id}`)).status).toBe(200);
      expect(seen[0].url).toBe(`/api/v1/admin/${route}/x/${sent}`);
    }
  });
});
