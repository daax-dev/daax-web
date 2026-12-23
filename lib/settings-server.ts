/**
 * Browser-side sync of the server-held security settings (dx#119).
 *
 * The server (Postgres, per user) is the authority for `containerImage`,
 * `basePath` and `claudeSkipPermissions`; the terminal server enforces the
 * admin-locked ones from the signed WS ticket. localStorage keeps a cache so
 * the existing synchronous `getSettings()` callers keep working. Every other
 * setting is a pure UI preference and stays in localStorage only.
 *
 * Client-safe: no server imports.
 */
import {
  getEffectiveDefaults,
  saveSettings,
  type DaaxSettings,
} from "./settings";

export const SERVER_SECURITY_KEYS = [
  "containerImage",
  "basePath",
  "claudeSkipPermissions",
] as const;

export type ServerSecurityKey = (typeof SERVER_SECURITY_KEYS)[number];

export interface ServerSettingsState {
  /** False for the local operator / when the server holds no settings. */
  serverSide: boolean;
  /** Keys an admin locked; the UI shows them read-only. */
  locked: string[];
}

const NONE: ServerSettingsState = { serverSide: false, locked: [] };

function pick(src: Record<string, unknown>): Partial<DaaxSettings> {
  const out: Record<string, unknown> = {};
  for (const k of SERVER_SECURITY_KEYS) {
    if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  }
  return out as Partial<DaaxSettings>;
}

/** Which cached keys came from the server, so a cleared one can be noticed. */
const SUPPLIED_KEY = "daax-server-supplied-settings";

/**
 * Cache the server's values. A key it supplied before and now omits was cleared
 * there, so it returns to its default. A browser value the server never held
 * (saved before settings moved to the server) is kept.
 */
function cacheServerValues(
  values: Partial<DaaxSettings>,
  rest: Partial<DaaxSettings> = {},
): void {
  let before: unknown = [];
  try {
    before = JSON.parse(localStorage.getItem(SUPPLIED_KEY) ?? "[]");
  } catch {
    // Unreadable: treat as nothing supplied.
  }
  const defaults = getEffectiveDefaults();
  const cleared = SERVER_SECURITY_KEYS.filter(
    (k) => Array.isArray(before) && before.includes(k) && !(k in values),
  );
  saveSettings({
    ...rest,
    ...Object.fromEntries(cleared.map((k) => [k, defaults[k]])),
    ...values,
  });
  localStorage.setItem(SUPPLIED_KEY, JSON.stringify(Object.keys(values)));
}

/**
 * Pull the effective server values into the localStorage cache. Network or
 * server errors leave the cache as it is (the terminal still enforces locks).
 */
export async function loadServerSecuritySettings(): Promise<ServerSettingsState> {
  try {
    const res = await fetch("/api/settings/user", { cache: "no-store" });
    if (!res.ok) return NONE;
    const body = await res.json();
    if (!body?.serverSide) return NONE;
    cacheServerValues(pick(body.settings ?? {}));
    return {
      serverSide: true,
      locked: Array.isArray(body.locked) ? body.locked : [],
    };
  } catch {
    return NONE;
  }
}

async function putOwn(
  own: Record<string, unknown>,
): Promise<
  { ok: true; values: Partial<DaaxSettings> } | { ok: false; error: string }
> {
  try {
    const res = await fetch("/api/settings/user", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings: own }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, values: pick(body?.settings ?? {}) };
    return { ok: false, error: body?.error || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Save everything except the server-held keys. For the local operator there
 * are none, so everything is saved.
 */
export function savePreferences(
  state: ServerSettingsState,
  settings: DaaxSettings,
): void {
  const local: Partial<DaaxSettings> = { ...settings };
  if (state.serverSide) for (const k of SERVER_SECURITY_KEYS) delete local[k];
  saveSettings(local);
}

/**
 * Save the settings form. Server-held keys go to the server first and reach
 * the local cache only as the values it accepted; if it refuses, the cache
 * keeps what it had. Preferences are saved either way.
 */
export async function saveAllSettings(
  state: ServerSettingsState,
  settings: DaaxSettings,
): Promise<
  { ok: true; values: Partial<DaaxSettings> } | { ok: false; error: string }
> {
  if (!state.serverSide) {
    saveSettings(settings);
    return { ok: true, values: {} };
  }
  const own: Record<string, unknown> = {};
  for (const k of SERVER_SECURITY_KEYS) {
    if (!state.locked.includes(k)) own[k] = settings[k];
  }
  const result = await putOwn(own);
  if (result.ok) cacheServerValues(result.values, settings);
  else savePreferences(state, settings);
  return result;
}

/** Clear the caller's own server-held values; admin defaults and locks stay. */
export async function resetServerSecuritySettings(
  state: ServerSettingsState,
): Promise<{ ok: boolean; error?: string }> {
  return state.serverSide ? putOwn({}) : { ok: true };
}
