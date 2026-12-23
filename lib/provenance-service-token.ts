import { NextResponse } from "next/server";

/**
 * How the provenance admin proxies authenticate to provenance (#540): a service
 * token, sent on writes only. Provenance needs none for reads. Server side only;
 * the value must not reach a log, an error message or a response.
 */

type WriteAuth =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; response: NextResponse };

/**
 * The credentials for one proxied request. Read per request, so a changed value
 * needs no rebuild. Unset sends none, which a provenance that does not check
 * tokens accepts; one that does answers 401 (see `tokenRejected`).
 */
export function provenanceAuth(method: string): WriteAuth {
  const token = process.env.PROVENANCE_API_TOKEN?.trim();
  if (method === "GET" || !token) return { ok: true, headers: {} };
  // fetch() quotes an illegal header value in the error it throws, and the
  // proxies log that error, so such a token must never get that far.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    return {
      ok: false,
      response: misconfigured(
        "PROVENANCE_API_TOKEN contains characters that are not allowed in a header",
      ),
    };
  }
  return { ok: true, headers: { Authorization: `Bearer ${token}` } };
}

/**
 * The response for an upstream 401. The browser's session is fine, so passing
 * the 401 on would wrongly read as "logged out".
 */
export function tokenRejected(): NextResponse {
  return misconfigured(
    "Provenance rejected daax's service token. Set PROVENANCE_API_TOKEN to the same value for daax and provenance",
  );
}

function misconfigured(error: string): NextResponse {
  console.error(`[provenance-admin] ${error}`);
  return NextResponse.json({ error }, { status: 502 });
}
