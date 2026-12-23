/**
 * Ticketed WebSocket round trip against the built terminal image (#539).
 *
 * tests/server/ws-handshake.test.ts covers the auth decision in-process. This
 * one starts the real image, so the `ws` server, node-pty and the ticket check
 * run as they ship. The client arrives through a published port, so it is not a
 * loopback peer and only a ticket can admit it.
 *
 * Run with `DAAX_TERMINAL_IMAGE=<image> bun run test:image`. Needs Docker. The
 * container gets no Docker socket, and the session is a plain shell inside it.
 * A `local` session runs /bin/zsh, which the image does not ship (its terminals
 * normally run in agent containers), so the test links bash there in its own
 * container.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import { mintTicket } from "@/lib/ws-ticket";
import { WS_TICKET_SUBPROTOCOL } from "@/lib/ws-ticket-protocol";

const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8" }).trim();

const name = `daax-ws-roundtrip-${randomBytes(4).toString("hex")}`;
const admin = randomUUID();
let url: string;

interface Outcome {
  protocol: string;
  output: string;
  closeCode?: number;
}

/** Connect; with `input`, type it and resolve once `until` is printed. */
function connect(
  ticket?: string,
  input?: string,
  until?: string,
): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `${url}/?mode=local&mount=~/prj`,
      ticket ? [WS_TICKET_SUBPROTOCOL, ticket] : [],
      { origin: "http://localhost:4200" },
    );
    const outcome: Outcome = { protocol: "", output: "" };
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timed out; terminal output: ${outcome.output}`));
    }, 20_000);
    ws.on("open", () => (outcome.protocol = ws.protocol));
    ws.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === "session" && input) {
        ws.send(JSON.stringify({ type: "input", data: input }));
      }
      if (message.type === "output") outcome.output += message.data;
      if (until && outcome.output.includes(until)) ws.close(1000);
    });
    ws.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ...outcome, closeCode: code });
    });
    ws.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

beforeAll(async () => {
  const image = process.env.DAAX_TERMINAL_IMAGE;
  if (!image) throw new Error("set DAAX_TERMINAL_IMAGE to the image to test");

  process.env.DAAX_WS_TOKEN_SECRET = randomBytes(32).toString("hex");
  docker(
    ...["run", "-d", "--name", name, "-p", "127.0.0.1::4201"],
    // Name only: docker reads the value from this process's environment.
    ...["-e", "DAAX_WS_TOKEN_SECRET", "-e", "DAAX_REQUIRE_AUTH=1"],
    ...["-e", `DAAX_ADMIN_USERS=${admin}`, image],
  );
  docker("exec", "-u", "0", name, "ln", "-s", "/bin/bash", "/bin/zsh");
  url = `ws://${docker("port", name, "4201/tcp").split("\n")[0]}`;

  const deadline = Date.now() + 60_000;
  while (!docker("logs", name).includes("WebSocket server running")) {
    if (Date.now() > deadline) {
      throw new Error(`server did not start:\n${docker("logs", name)}`);
    }
    await new Promise((done) => setTimeout(done, 500));
  }
});

afterAll(() => {
  try {
    docker("rm", "-fv", name);
  } catch {
    // It never started.
  }
});

describe("terminal image: ticketed WebSocket round trip (#539)", () => {
  it("runs a typed command and returns its output, once per ticket", async () => {
    const { token } = mintTicket(admin, undefined, { hostShell: true });

    // The product appears only in the command's output, not in its echo.
    const first = await connect(token, "echo rt-$((6*7))\r", "rt-42");
    expect(first.protocol).toBe(WS_TICKET_SUBPROTOCOL);
    expect(first.output).toContain("rt-42");
    expect(first.closeCode).toBe(1000);

    const replay = await connect(token);
    expect(replay.closeCode).toBe(1008);
    expect(replay.output).toBe("");
  });

  it("refuses a client without a ticket", async () => {
    const refused = await connect();
    expect(refused.closeCode).toBe(1008);
    expect(refused.output).toBe("");
  });
});
