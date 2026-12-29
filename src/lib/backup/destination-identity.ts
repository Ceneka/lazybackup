/**
 * Physical identity of a destination endpoint, independent of the stored
 * profile/server row id. Two S3 profiles pointing at the same endpoint+bucket
 * (or two server rows for the same host and port) share one identity.
 *
 * Pure and browser-safe: no DB imports.
 */

export type ServerEndpointDetails = {
  id?: string | null;
  host?: string | null;
  port?: number | null;
  username?: string | null;
};

export type S3EndpointDetails = {
  id?: string | null;
  endpoint?: string | null;
  bucket?: string | null;
};

/**
 * Normalize an S3 endpoint URL for comparison: lowercase host, no default
 * port (URL.host drops :443/:80), no trailing slash. Returns null when the
 * endpoint is empty or not an http(s) URL.
 */
export function normalizeS3EndpointForIdentity(endpoint: string): string | null {
  const trimmed = endpoint.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${pathname}`;
  } catch {
    return null;
  }
}

/**
 * Physical identity of a server destination: host (lowercase) + port.
 * Absolute paths are the same storage regardless of the SSH login user; a
 * relative or `~` path resolves against that user's home/cwd, so the username
 * is part of the identity there.
 */
export function serverPhysicalEndpointIdentity(
  server: ServerEndpointDetails | null | undefined,
  destinationPath: string
): string | null {
  const host = server?.host?.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return null;
  const port =
    typeof server?.port === 'number' && Number.isInteger(server.port) && server.port > 0
      ? server.port
      : 22;
  const path = destinationPath.trim();
  if (!path.startsWith('/')) {
    const username = server?.username?.trim();
    if (!username) return null;
    return `server:${username}@${host}:${port}`;
  }
  return `server:${host}:${port}`;
}

/** Physical identity of an S3 destination: normalized endpoint + bucket. */
export function s3PhysicalEndpointIdentity(
  profile: S3EndpointDetails | null | undefined
): string | null {
  const endpoint = profile?.endpoint?.trim();
  const bucket = profile?.bucket?.trim();
  if (!endpoint || !bucket) return null;
  const normalized = normalizeS3EndpointForIdentity(endpoint);
  if (!normalized) return null;
  return `s3:${normalized}/${bucket}`;
}

/** Parse the `<endpoint>|<bucket>` marker stored on S3 history snapshots. */
export function s3PhysicalIdentityFromLocation(
  location: string | null | undefined
): string | null {
  if (!location) return null;
  const separator = location.lastIndexOf('|');
  if (separator <= 0) return null;
  return s3PhysicalEndpointIdentity({
    endpoint: location.slice(0, separator),
    bucket: location.slice(separator + 1),
  });
}
