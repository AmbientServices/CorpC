/**
 * <pitch>
 * Ids that reach the display from outside the session — a URL's `id=`, a history entry an older page saved, a facade caller that still passes a
 * number — read as the session's own, so each names the same record (SPEC "Ids are strings").
 * </pitch>
 * <pledge>
 * Ids in the display are opaque strings the session hands out: compared for equality and used as keys, never parsed, ordered or computed with.
 * `asId(value)` is the decimal string for a decimal string (leading zeros dropped, at most MAX_ID_DIGITS digits, no sign) or for a whole number
 * from 0; null for anything else. `isId(value)` is whether `asId` reads it.
 * </pledge>
 */

/** The most digits an id is written with: a 64-bit record id. */
export const MAX_ID_DIGITS = 20;

/**
 * `value` as an id the session takes: a decimal string (leading zeros dropped), or a whole number from 0 written in decimal (a number from an older
 * entry or caller). Null for anything else.
 * @param {unknown} value @returns {string|null}
 */
export function asId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_DIGITS || !/^\d+$/.test(value)) return null;
  return value.replace(/^0+(?=\d)/, '');
}

/** Whether `value` is an id (`asId` reads it). */
export const isId = (value) => asId(value) !== null;
