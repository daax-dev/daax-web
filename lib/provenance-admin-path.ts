/**
 * The upstream path for a provenance admin proxy, from its catch-all segments,
 * or null if a segment could change where the request goes (#540).
 *
 * Next decodes each segment, so an encoded "/" or ".." arrives here as the real
 * character. Joined as is, it would leave the proxied prefix and reach another
 * provenance route with the proxy's credentials.
 */
export function upstreamPath(segments: string[]): string | null {
  const unsafe = (segment: string) =>
    ["", ".", ".."].includes(segment) || /[/\\]/.test(segment);
  if (segments.length === 0 || segments.some(unsafe)) return null;
  return segments.map(escapeSegment).join("/");
}

/**
 * Percent-encode a segment exactly as Go's net/url does by default. Provenance's
 * router matches on the undecoded path when a request is escaped any other way,
 * so an id "a:b" sent as "a%3Ab" would not be found.
 */
function escapeSegment(segment: string): string {
  return encodeURIComponent(segment)
    .replace(/%(?:24|26|2B|2C|3A|3B|3D|40)/g, decodeURIComponent) // $&+,:;=@
    .replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}
