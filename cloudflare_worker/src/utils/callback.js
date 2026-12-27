const utf8Encoder = new TextEncoder();

export function utf8ByteLength(str) {
  return utf8Encoder.encode(String(str || '')).byteLength;
}

/**
 * Builds Telegram callback_data strictly validating UTF-8 byte length <= maxBytes (default 64).
 * Never silently truncates IDs in the middle.
 */
export function safeCallbackData(prefix, value = '', maxBytes = 64) {
  const p = String(prefix ?? '');
  const v = value === null || value === undefined ? '' : String(value);
  const full = v ? `${p}${v}` : p;
  const len = utf8ByteLength(full);
  if (len > maxBytes) {
    throw new RangeError(`callback_data exceeds ${maxBytes} UTF-8 bytes (${len}): "${full.slice(0, 32)}..."`);
  }
  return full;
}
