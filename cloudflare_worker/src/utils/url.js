const PRIVATE_IPV4_REGEX =
  /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|0\.)/;

function isLocalhostHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function isPrivateIpLiteral(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (PRIVATE_IPV4_REGEX.test(h)) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  return false;
}

/**
 * Validates and normalizes an upstream base URL or template URL.
 * - Requires https: for external hosts.
 * - Allows http: only for localhost / 127.0.0.1 / [::1] when allowLocalHttp=true.
 * - Blocks private IP literals (RFC1918, link-local, metadata endpoints).
 * - Rejects file:, javascript:, data:, and embedded credentials.
 */
export function normalizeAllowedBaseUrl(raw, { allowLocalHttp = true, keepPlaceholder = false } = {}) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const probeInput = keepPlaceholder ? trimmed.replace(/\{username\}/g, 'exampleuser') : trimmed;
  let parsed;
  try {
    parsed = new URL(probeInput);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();

  if (protocol === 'http:') {
    if (!allowLocalHttp || !isLocalhostHost(host)) return null;
  } else if (protocol !== 'https:') {
    return null;
  } else if (isPrivateIpLiteral(host)) {
    return null;
  }

  return trimmed.replace(/\/+$/, '');
}
