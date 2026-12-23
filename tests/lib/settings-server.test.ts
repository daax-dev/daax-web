/** Server-held settings are saved to the server first; the cache follows it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, getSettings, saveSettings } from "@/lib/settings";
import {
  loadServerSecuritySettings,
  resetServerSecuritySettings,
  saveAllSettings,
  savePreferences,
} from "@/lib/settings-server";

const server = vi.fn();
const reply = (status: number, body: object) =>
  server.mockResolvedValue(new Response(JSON.stringify(body), { status }));
const sent = () => JSON.parse(server.mock.calls[0][1].body).settings;

const before = {
  ...DEFAULT_SETTINGS,
  basePath: "~/old",
  containerImage: "jpoley/daax-agents:old",
  claudeSkipPermissions: false,
};
const edited = {
  ...before,
  basePath: "~/new",
  containerImage: "jpoley/daax-agents:new",
  claudeSkipPermissions: true,
  viteAllowedHosts: ["a.example"],
};
const held = { serverSide: true, locked: ["containerImage"] };

beforeEach(() => {
  // The shared setup stubs localStorage; give it a memory.
  const stored = new Map<string, string>();
  vi.mocked(localStorage.getItem).mockImplementation(
    (k) => stored.get(k) ?? null,
  );
  vi.mocked(localStorage.setItem).mockImplementation(
    (k, v) => void stored.set(k, v),
  );
  saveSettings(before);
  server.mockReset();
  vi.stubGlobal("fetch", server);
});
afterEach(() => vi.unstubAllGlobals());

describe("saveAllSettings", () => {
  it("stores the values the server accepted, never an edited locked one", async () => {
    reply(200, {
      settings: {
        basePath: "~/new",
        containerImage: "jpoley/daax-agents:admin",
        claudeSkipPermissions: true,
      },
    });
    const result = await saveAllSettings(held, edited);
    expect(result.ok).toBe(true);
    expect(sent()).toEqual({ basePath: "~/new", claudeSkipPermissions: true });
    expect(getSettings()).toMatchObject({
      basePath: "~/new",
      containerImage: "jpoley/daax-agents:admin",
      claudeSkipPermissions: true,
      viteAllowedHosts: ["a.example"],
    });
  });

  it.each([400, 503])(
    "keeps the cached security values when the server answers %i",
    async (status) => {
      reply(status, { error: "no" });
      expect(await saveAllSettings(held, edited)).toEqual({
        ok: false,
        error: "no",
      });
      expect(getSettings()).toMatchObject({
        basePath: "~/old",
        containerImage: "jpoley/daax-agents:old",
        claudeSkipPermissions: false,
        // Preferences are not the server's business and are saved.
        viteAllowedHosts: ["a.example"],
      });
    },
  );

  it("keeps them when the server cannot be reached", async () => {
    server.mockRejectedValue(new Error("offline"));
    expect(await saveAllSettings(held, edited)).toMatchObject({ ok: false });
    expect(getSettings().basePath).toBe("~/old");
  });

  it("saves everything locally for the local operator", async () => {
    await saveAllSettings({ serverSide: false, locked: [] }, edited);
    expect(server).not.toHaveBeenCalled();
    expect(getSettings()).toMatchObject({
      basePath: "~/new",
      containerImage: "jpoley/daax-agents:new",
    });
  });
});

it("savePreferences leaves server-held values alone", () => {
  savePreferences(held, edited);
  expect(getSettings()).toMatchObject({
    basePath: "~/old",
    viteAllowedHosts: ["a.example"],
  });
});

describe("loadServerSecuritySettings", () => {
  const load = (settings: object) => {
    reply(200, { serverSide: true, settings, locked: [] });
    return loadServerSecuritySettings();
  };

  it("returns a key to its default once the server stops supplying it", async () => {
    await load({ basePath: "~/admin", claudeSkipPermissions: false });
    expect(getSettings().basePath).toBe("~/admin");
    await load({ claudeSkipPermissions: false });
    expect(getSettings()).toMatchObject({
      basePath: DEFAULT_SETTINGS.basePath,
      claudeSkipPermissions: false,
    });
  });

  it("does the same for a value this browser saved to the server", async () => {
    reply(200, { settings: { basePath: "~/new" } });
    await saveAllSettings(held, edited);
    await load({});
    expect(getSettings().basePath).toBe(DEFAULT_SETTINGS.basePath);
  });

  it("keeps a browser value the server has never held", async () => {
    await load({});
    expect(getSettings()).toMatchObject({
      basePath: "~/old",
      claudeSkipPermissions: false,
    });
  });
});

describe("resetServerSecuritySettings", () => {
  it("clears the caller's own values on the server", async () => {
    reply(200, { settings: {} });
    expect((await resetServerSecuritySettings(held)).ok).toBe(true);
    expect(sent()).toEqual({});
  });

  it("reports a failure, and does nothing for the local operator", async () => {
    reply(503, { error: "down" });
    expect(await resetServerSecuritySettings(held)).toEqual({
      ok: false,
      error: "down",
    });
    server.mockReset();
    expect(
      await resetServerSecuritySettings({ serverSide: false, locked: [] }),
    ).toEqual({ ok: true });
    expect(server).not.toHaveBeenCalled();
  });
});
