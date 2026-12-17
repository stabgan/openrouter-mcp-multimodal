/** Cheap pre-check for the `__proto__` guard; also matches the escaped spelling `\\u005f_proto__`. */
const MAYBE_PROTO = /__proto__|\\u005f/i;

/** Parse JSON from an upstream or cache boundary without accepting `__proto__` keys. */
export function parseJson(raw: string): unknown {
  return MAYBE_PROTO.test(raw)
    ? JSON.parse(raw, (key, value) => (key === '__proto__' ? undefined : value))
    : JSON.parse(raw);
}
