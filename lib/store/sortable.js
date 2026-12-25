// The value half of an index key, in the engine's sortable string encoding — decode AND encode, because the navigation layer builds keys:
//   * IndexSortable (AtomicFileDatabase/AtomicFileDatabase/IndexSortable.cs), the engine's ONLY sortable encoding: signed integers, reals, decimals and
//     time spans (ticks) in its signed form (a class character, a 4-digit magnitude, complemented digits and a terminator for negatives), and
//     unsigned integers, GUIDs, dates and times and strings (StripForS3) in the forms it shares unchanged with the older record store's SimpleSortable.
// `sortableStringValue(kind, value)` is IndexableValue.SortableStringValue: which form each RecordScalarKind uses.
//
// Doubles are formatted the way .NET Core 3.0+ does ("G17", then "F{n}" / "F0" when G17 went scientific), reproduced exactly with BigInt
// arithmetic rather than toFixed (which stops at 100 digits). Longs and ticks travel as BigInt; decoders expose them through the long rule
// (varint.js `toSafe`). Dates are taken and returned as TICKS (100 ns since 0001-01-01, UTC): a JS Date cannot hold the seventh digit.
// Not ported: the older record store's LatestFirst* and *DatePath encodings and Roundtrippable, which were never the engine's and are not in IndexSortable.
// `decodeTermValue(valueType, stored)` (TermDisplay, 2026-11-20 from session.js) is a stored corpus term back in its written form, here because it imports
// nothing beyond this module, so the mapping (src/session/mapping.js) reads one without an import cycle.
// No Node imports: this module runs unchanged in the browser.
// Pitch: the one place the explorer reads and builds an index key's value. Pledge: as IndexSortable and IndexableValue.SortableStringValue, exactly,
// so a key built here finds what the engine wrote (equal numbers share one key: trailing fraction zeros are dropped). Plan: string and BigInt arithmetic.

import { toSafe } from './varint.js';

const LONG_MIN = -(1n << 63n);
const LONG_MAX = (1n << 63n) - 1n;
const ULONG_MAX = (1n << 64n) - 1n;

// ---------------------------------------------------------------------------------------------------------------- .NET number formatting

/**
 * A double as .NET Core's `ToString("G17", InvariantCulture)`: 17 significant digits, trailing zeros trimmed, fixed-point when the scientific
 * exponent is in -5 < e < 17, otherwise "d.dddE+XX" (at least two exponent digits).
 */
export function formatG17(d) {
  if (Number.isNaN(d)) return 'NaN';
  if (d === Infinity) return 'Infinity';
  if (d === -Infinity) return '-Infinity';
  if (d === 0) return Object.is(d, -0) ? '-0' : '0';
  const negative = d < 0;
  const [mantissa, exponentText] = Math.abs(d).toExponential(16).split('e');
  const exponent = Number(exponentText);
  const digits = mantissa.replace('.', '').replace(/0+$/, '') || '0';
  const sign = negative ? '-' : '';
  if (exponent > -5 && exponent < 17) {
    if (exponent >= 0) {
      const whole = digits.length > exponent + 1 ? digits.slice(0, exponent + 1) : digits.padEnd(exponent + 1, '0');
      const fraction = digits.length > exponent + 1 ? digits.slice(exponent + 1) : '';
      return sign + whole + (fraction ? `.${fraction}` : '');
    }
    return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`;
  }
  const head = digits[0] + (digits.length > 1 ? `.${digits.slice(1)}` : '');
  const e = Math.abs(exponent).toString().padStart(2, '0');
  return `${sign}${head}E${exponent < 0 ? '-' : '+'}${e}`;
}

/**
 * A double as .NET Core's exact `ToString("F{places}")`: the exact binary value rounded to `places` decimals, an exact tie going to the EVEN
 * digit (the engine's Dragon4: "if we are directly in the middle, round towards the even digit").
 * @param {number} d a finite double
 * @param {number} places 0 or more
 */
export function formatFixed(d, places) {
  if (!Number.isFinite(d)) throw new RangeError(`${d} has no fixed-point form.`);
  const negative = d < 0 || Object.is(d, -0);
  const { numerator, denominatorPower } = exactBinary(Math.abs(d));
  // value = numerator / 2^denominatorPower; scaled = value * 10^places, rounded half-up.
  const scaledNumerator = numerator * 10n ** BigInt(places);
  const denominator = 1n << BigInt(denominatorPower);
  let scaled = scaledNumerator / denominator;
  const twiceRemainder = (scaledNumerator % denominator) * 2n;
  if (twiceRemainder > denominator || (twiceRemainder === denominator && (scaled & 1n) === 1n)) scaled += 1n;
  let text = scaled.toString();
  if (places > 0) {
    text = text.padStart(places + 1, '0');
    text = `${text.slice(0, -places)}.${text.slice(-places)}`;
  }
  // .NET prints a negative value that rounds to zero with its sign ("-0.00"), exactly as it does any other negative.
  return (negative && d !== 0 ? '-' : '') + text;
}

// A finite non-negative double as numerator / 2^power, exactly.
function exactBinary(d) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, d);
  const bits = view.getBigUint64(0);
  const exponentBits = Number((bits >> 52n) & 0x7ffn);
  let mantissa = bits & ((1n << 52n) - 1n);
  let power;
  if (exponentBits === 0) {
    power = 1074;   // subnormal: mantissa * 2^-1074
  } else {
    mantissa |= 1n << 52n;
    power = 1075 - exponentBits;
  }
  if (power <= 0) return { numerator: mantissa << BigInt(-power), denominatorPower: 0 };
  return { numerator: mantissa, denominatorPower: power };
}

// The plain-decimal text IndexSortable.Encode(double) feeds its number encoder (2026-12-09, Rust port item 3): the SHORTEST ROUND-TRIP decimal, which
// is what JavaScript's own Number-to-string gives (.NET's "R" is the same digits), with an exponent expanded by moving the point and adding zeros,
// never by printing more of the binary value. Parser version "0" spelled it by G17 (plainDoubleTextG17); the engine keeps that only for unindexing "0" rows.
function plainDoubleText(d) {
  const s = String(d);
  const e = s.search(/[Ee]/);
  if (e < 0) return s;
  const power = Number(s.slice(e + 1));
  let mantissa = s.slice(0, e);
  const negative = mantissa.startsWith('-');
  if (negative) mantissa = mantissa.slice(1);
  const dot = mantissa.indexOf('.');
  const digits = dot < 0 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  const point = (dot < 0 ? mantissa.length : dot) + power;
  const plain = point <= 0 ? '0.' + '0'.repeat(-point) + digits
    : point >= digits.length ? digits + '0'.repeat(point - digits.length)
    : digits.slice(0, point) + '.' + digits.slice(point);
  return negative ? '-' + plain : plain;
}

// Parser version "0"'s plain text: G17, expanded when it went scientific (exponent < 0: F{17 - exponent} with trailing zeros and point trimmed; otherwise F0).
export function plainDoubleTextG17(d) {
  let s = formatG17(d);
  const e = s.search(/[Ee]/);
  if (e >= 0) {
    const exponent = Number(s.slice(e + 1));
    if (exponent < 0) {
      s = formatFixed(d, 17 - exponent).replace(/0+$/, '').replace(/\.$/, '');
    } else {
      s = d === Math.trunc(d) && Math.abs(d) >= 2 ** 53 ? BigInt(d).toString() : formatFixed(d, 0);
    }
  }
  return s;
}

// ---------------------------------------------------------------------------------------------------------------- dates as ticks

const TICKS_PER_DAY = 864_000_000_000n;
const TICKS_PER_SECOND = 10_000_000n;
const DAYS_TO_UNIX_EPOCH = 719_162n;   // 0001-01-01 to 1970-01-01

// Proleptic Gregorian civil date of a day count since 0001-01-01 (Howard Hinnant's civil_from_days, shifted to the .NET epoch).
function civilFromDayNumber(dayNumber) {
  const z = Number(BigInt(dayNumber) - DAYS_TO_UNIX_EPOCH) + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return { year, month, day };
}

// Day count since 0001-01-01 of a civil date (days_from_civil, shifted).
function dayNumberFromCivil(year, month, day) {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return BigInt(era * 146_097 + doe - 719_468) + DAYS_TO_UNIX_EPOCH;
}

const pad = (n, width) => String(n).padStart(width, '0');

/**
 * The parts of a tick count: civil date, time of day and the 7-digit fraction.
 * @param {bigint|number|string} ticks 100 ns units since 0001-01-01T00:00:00
 */
/**
 * A stored instant (StoredTime: seconds since 1970 and nanoseconds within that second) as StoredTime.ToText spells it: RFC 3339, UTC, seven fraction digits.
 * @param {bigint} seconds
 * @param {bigint} nanoseconds
 * @returns {string}
 */
export function unixTimeText(seconds, nanoseconds) {
  if (nanoseconds < 0n || nanoseconds >= 1_000_000_000n) throw new RangeError(`A stored time has ${nanoseconds} nanoseconds, outside 0 to 999,999,999.`);
  const p = ticksToParts(621_355_968_000_000_000n + BigInt(seconds) * 10_000_000n + BigInt(nanoseconds) / 100n);
  const pad = (n, width) => String(n).padStart(width, '0');
  return withoutTrailingZeros(`${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}T${pad(p.hour, 2)}:${pad(p.minute, 2)}:${pad(p.second, 2)}.${pad(p.fraction, 7)}Z`);
}

/**
 * (2026-11-20) An ISO 8601 time's text with its seconds' fraction trimmed of trailing zeros, and left out when it is zero (StoredTime.WithoutTrailingZeros):
 * `2026-09-10T13:45:00.2500000Z` is `2026-09-10T13:45:00.25Z`, `13:45:00.000` is `13:45:00`. Every time the engine writes as text is spelled so.
 * @param {string} text
 * @returns {string}
 */
export function withoutTrailingZeros(text) {
  return String(text).replace(/\.(\d*?)0+(?=\D|$)/, (all, kept) => (kept ? `.${kept}` : ''));
}

export function ticksToParts(ticks) {
  const t = BigInt(ticks);
  const dayNumber = t / TICKS_PER_DAY;
  const ofDay = t % TICKS_PER_DAY;
  const { year, month, day } = civilFromDayNumber(dayNumber);
  const seconds = Number(ofDay / TICKS_PER_SECOND);
  return { year, month, day, hour: Math.floor(seconds / 3600), minute: Math.floor(seconds / 60) % 60, second: seconds % 60, fraction: Number(ofDay % TICKS_PER_SECOND) };
}

/** Ticks of a civil date and time (UTC). */
export function partsToTicks({ year, month, day, hour = 0, minute = 0, second = 0, fraction = 0 }) {
  return dayNumberFromCivil(year, month, day) * TICKS_PER_DAY + BigInt(((hour * 60 + minute) * 60) + second) * TICKS_PER_SECOND + BigInt(fraction);
}

/** Ticks of a JS Date (millisecond precision). */
export function dateToTicks(date) {
  return BigInt(date.getTime()) * 10_000n + DAYS_TO_UNIX_EPOCH * TICKS_PER_DAY;
}

function ticksOf(value) {
  if (value instanceof Date) return dateToTicks(value);
  return BigInt(value);
}

// ---------------------------------------------------------------------------------------------------------------- Sortable

function magnitudeEncode(wholeDigitsMinusOne) {
  if (wholeDigitsMinusOne <= 0) return '';
  const leftoverDigits = (wholeDigitsMinusOne - 1) % 69;
  return String.fromCharCode(0x3a + leftoverDigits);   // ':' + leftover
}

function magnitudeDecode(input) {
  if (input.charCodeAt(0) < 0x3a) return { wholeDigits: 0, charsUsed: 0 };
  return { wholeDigits: input.charCodeAt(0) - 0x3a + 1, charsUsed: 1 };
}

// The kinds IndexSortable shares unchanged with the older record store's SimpleSortable, spread into IndexSortable below: one object, as
// the C# is one class. Every function is a static of the C# class, same name in camelCase.
const OTHER_KINDS = {
  /** @param {number|bigint|string} value 0 .. 2^64-1 */
  encodeUnsigned(value) {
    const v = BigInt(value);
    if (v < 0n || v > ULONG_MAX) throw new RangeError(`${value} is not a 64-bit unsigned value.`);
    if (v < 10n) return v.toString();
    const digits = v.toString();
    return magnitudeEncode(digits.length - 1) + digits;
  },

  /** @returns {number|string} the long rule applied to the ulong */
  decodeUnsigned(encoded) {
    const { charsUsed } = magnitudeDecode(encoded);
    let v = 0n;
    for (let offset = charsUsed; offset < encoded.length; ++offset) v = v * 10n + BigInt(encoded.charCodeAt(offset) - 0x30);
    return toSafe(BigInt.asUintN(64, v));
  },

  stripForS3(s) {
    // NUL, '/', DEL, U+FFFE and U+FFFF become '_', every lone surrogate U+FFFD (as a record's JSON has it); a surrogate pair is kept (IndexSortable.StripForS3)
    return s.replaceAll('\u0000', '_').replaceAll('/', '_').replaceAll('\u007f', '_').replaceAll('￾', '_').replaceAll('￿', '_').replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, String.fromCharCode(0xfffd));
  },

  /** A GUID in any of its usual spellings, as its "N" form (32 lowercase hex digits). */
  encodeGuid(guid) {
    const hex = String(guid).replace(/[{}()-]/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) throw new SyntaxError(`'${guid}' is not a GUID.`);
    return hex;
  },

  /** The "D" form of a stored "N" GUID. */
  decodeGuid(encoded) {
    const hex = IndexSortable.encodeGuid(encoded);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  },

  /** A UTC DateTime (ticks or a Date) as "yyyyMMddHHmmss.fffffff" — the "o" form with its separators removed. */
  encodeDateTime(ticks) {
    const p = ticksToParts(ticksOf(ticks));
    return `${pad(p.year, 4)}${pad(p.month, 2)}${pad(p.day, 2)}${pad(p.hour, 2)}${pad(p.minute, 2)}${pad(p.second, 2)}.${pad(p.fraction, 7)}`;
  },

  /** @returns {bigint} UTC ticks */
  decodeDateTime(encoded) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{7})$/.exec(encoded);
    if (!m) throw new SyntaxError(`'${encoded}' is not an encoded DateTime.`);
    return partsToTicks({ year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: +m[6], fraction: +m[7] });
  },

  /** A DateTimeOffset given as its UTC instant in ticks: the "o" form of the UTC value, separators removed. */
  // The UTC instant spelled exactly as a DateTime's (IndexSortable.Encode(DateTimeOffset)): no offset suffix, so the two kinds of term agree.
  encodeDateTimeOffset(utcTicks) { return IndexSortable.encodeDateTime(utcTicks); },

  /** @returns {bigint} UTC ticks */
  decodeDateTimeOffset(encoded) {
    return IndexSortable.decodeDateTime(encoded);
  },

  /** A DateOnly given as its day number (days since 0001-01-01) or "yyyy-MM-dd": "yyyyMMdd". */
  encodeDateOnly(day) {
    if (typeof day === 'string') {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
      if (!m) throw new SyntaxError(`'${day}' is not a yyyy-MM-dd date.`);
      return `${m[1]}${m[2]}${m[3]}`;
    }
    const p = civilFromDayNumber(BigInt(day));
    return `${pad(p.year, 4)}${pad(p.month, 2)}${pad(p.day, 2)}`;
  },

  /** @returns {number} the day number */
  decodeDateOnly(encoded) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(encoded);
    if (!m) throw new SyntaxError(`'${encoded}' is not an encoded DateOnly.`);
    return Number(dayNumberFromCivil(+m[1], +m[2], +m[3]));
  },

  /** A TimeOnly given as ticks since midnight: "HHmmss.fffffff". */
  encodeTimeOnly(ticks) {
    const p = ticksToParts(BigInt(ticks) % TICKS_PER_DAY);
    return `${pad(p.hour, 2)}${pad(p.minute, 2)}${pad(p.second, 2)}.${pad(p.fraction, 7)}`;
  },

  /** @returns {bigint} ticks since midnight */
  decodeTimeOnly(encoded) {
    const m = /^(\d{2})(\d{2})(\d{2})\.(\d{7})$/.exec(encoded);
    if (!m) throw new SyntaxError(`'${encoded}' is not an encoded TimeOnly.`);
    return BigInt(((+m[1] * 60 + +m[2]) * 60) + +m[3]) * TICKS_PER_SECOND + BigInt(+m[4]);
  },

  /** A TimeSpan given as ticks: the ticks in the signed form. */
  encodeTimeSpan(ticks) { return IndexSortable.encode(BigInt(ticks)); },

  /** @returns {number|string} the ticks, by the long rule */
  decodeTimeSpan(encoded) { return IndexSortable.decodeSigned(encoded); },
};

// ---------------------------------------------------------------------------------------------------------------- IndexSortable

const NEGATIVE_INFINITY_CLASS = '0';
const NEGATIVE_CLASS = '1';
const NON_NEGATIVE_CLASS = '3';
const POSITIVE_INFINITY_CLASS = '4';
const NEGATIVE_TERMINATOR = '~';
const MAGNITUDE_DIGITS = 4;
const MAXIMUM_WHOLE_DIGITS = 9999;

function complementDigits(digits, complement) {
  if (!complement) return digits;
  let out = '';
  for (const c of digits) out += String.fromCharCode(0x39 - (c.charCodeAt(0) - 0x30));
  return out;
}

/** Port of IndexSortable: the ORDERED encoding the index writes for every scalar kind (signed numbers here, the other kinds from OTHER_KINDS). */
export const IndexSortable = Object.freeze({
  NEGATIVE_INFINITY: NEGATIVE_INFINITY_CLASS,
  POSITIVE_INFINITY: POSITIVE_INFINITY_CLASS,
  MAXIMUM_WHOLE_DIGITS,

  encodeSignedNumber(number) {
    if (!number) throw new SyntaxError('An empty string is not a number.');
    let negative = number[0] === '-';
    const magnitudeText = negative ? number.slice(1) : number;
    if (magnitudeText.length === 0) throw new SyntaxError(`'${number}' has a sign and no digits.`);
    const point = magnitudeText.indexOf('.');
    let whole = point < 0 ? magnitudeText : magnitudeText.slice(0, point);
    let fraction = point < 0 ? '' : magnitudeText.slice(point + 1);
    if (!/^[0-9]*$/.test(whole) || !/^[0-9]*$/.test(fraction)) throw new SyntaxError(`'${number}' is not a plain decimal representation.`);
    // Trailing fraction zeros say nothing: "1.50" gets 1.5's key (2026-12-07, as the C# does).
    fraction = fraction.replace(/0+$/, '');
    // Normalized to significant digits, keeping one, so "0.5" stays a one-whole-digit value.
    let first = 0;
    while (first < whole.length - 1 && whole[first] === '0') ++first;
    whole = whole.length === 0 ? '0' : whole.slice(first);
    // A negative zero is zero.
    if (whole === '0' && fraction.replace(/0+$/, '').length === 0) { negative = false; whole = '0'; fraction = ''; }
    if (whole.length > MAXIMUM_WHOLE_DIGITS) throw new SyntaxError(`'${number}' has ${whole.length} whole digits, past the ${MAXIMUM_WHOLE_DIGITS} this encoding can order.`);
    const magnitude = negative ? MAXIMUM_WHOLE_DIGITS - whole.length : whole.length;
    let out = (negative ? NEGATIVE_CLASS : NON_NEGATIVE_CLASS) + String(magnitude).padStart(MAGNITUDE_DIGITS, '0') + complementDigits(whole, negative);
    if (fraction.length > 0) out += `.${complementDigits(fraction, negative)}`;
    if (negative) out += NEGATIVE_TERMINATOR;
    return out;
  },

  decodeSignedNumber(encoded) {
    if (!encoded) throw new SyntaxError('An empty string is not an encoded number.');
    // double.NegativeInfinity.ToString(InvariantCulture), as the C# returns it.
    if (encoded === NEGATIVE_INFINITY_CLASS) return '-Infinity';
    if (encoded === POSITIVE_INFINITY_CLASS) return 'Infinity';
    const negative = encoded[0] === NEGATIVE_CLASS;
    if (!negative && encoded[0] !== NON_NEGATIVE_CLASS) throw new SyntaxError(`'${encoded}' does not begin with a known class character.`);
    if (encoded.length < 1 + MAGNITUDE_DIGITS) throw new SyntaxError(`'${encoded}' is too short to carry a magnitude.`);
    let end = encoded.length;
    if (negative) {
      if (encoded[end - 1] !== NEGATIVE_TERMINATOR) throw new SyntaxError(`'${encoded}' is a negative encoding with no terminator.`);
      --end;
    }
    let out = negative ? '-' : '';
    for (let i = 1 + MAGNITUDE_DIGITS; i < end; ++i) {
      const c = encoded[i];
      if (c === '.') { out += '.'; continue; }
      if (c < '0' || c > '9') throw new SyntaxError(`'${encoded}' holds '${c}' where a digit belongs.`);
      out += negative ? String.fromCharCode(0x39 - (c.charCodeAt(0) - 0x30)) : c;
    }
    return out;
  },

  /** @param {number|bigint|string} value a long */
  encode(value) { return IndexSortable.encodeSignedNumber(BigInt(value).toString()); },

  encodeDouble(value) {
    if (Number.isNaN(value)) throw new RangeError('NaN has no position in a sorted order: it compares false against every value including itself.');
    if (value === -Infinity) return NEGATIVE_INFINITY_CLASS;
    if (value === Infinity) return POSITIVE_INFINITY_CLASS;
    let plain = plainDoubleText(value);
    if (plain.length === 0 || plain === '-') plain = '0';
    return IndexSortable.encodeSignedNumber(plain);
  },

  /** @param {string} text a decimal's invariant "G29" text */
  encodeDecimal(text) { return IndexSortable.encodeSignedNumber(text); },

  /** @returns {number|string} the long rule */
  decodeSigned(encoded) {
    const v = BigInt(IndexSortable.decodeSignedNumber(encoded));
    if (v < LONG_MIN || v > LONG_MAX) throw new RangeError(`${v} does not fit a long.`);
    return toSafe(v);
  },

  decodeDouble(encoded) {
    if (encoded === NEGATIVE_INFINITY_CLASS) return -Infinity;
    if (encoded === POSITIVE_INFINITY_CLASS) return Infinity;
    return Number(IndexSortable.decodeSignedNumber(encoded));
  },

  /** @returns {string} the decimal's text (decimals are not doubles) */
  decodeDecimal(encoded) { return IndexSortable.decodeSignedNumber(encoded); },

  ...OTHER_KINDS,
});

// ---------------------------------------------------------------------------------------------------------------- IndexableValue

/**
 * The value half of a term key for a value of a RecordScalarKind (IndexableValue.SortableStringValue), keyed by the enum member's name.
 * Strings pass through StripForS3; dates are UTC ticks (or a Date); decimals are their text; the unsigned kinds take a non-negative integer.
 * @param {string} kind RecordScalarKind name: Boolean, Byte, SignedByte, Character, String, Text, ShortText, Short, UnsignedShort, Integer,
 *   UnsignedInteger, Long, UnsignedLong, Guid, Single, Double, Decimal, TimeOnly, DateOnly, TimeSpan, DateTime, DateTimeOffset, Custom
 */
export function sortableStringValue(kind, value) {
  switch (kind) {
    case 'Boolean': return value ? '1' : '0';
    case 'SignedByte': case 'Short': case 'Integer': case 'Long': return IndexSortable.encode(value);
    case 'Byte': case 'UnsignedShort': case 'UnsignedInteger': case 'UnsignedLong': return IndexSortable.encodeUnsigned(value);
    case 'Character': case 'String': case 'Text': case 'ShortText': case 'Custom': return IndexSortable.stripForS3(String(value));
    case 'Guid': return IndexSortable.encodeGuid(value);
    case 'Decimal': return IndexSortable.encodeDecimal(String(value));
    case 'Single': case 'Double': return IndexSortable.encodeDouble(Number(value));
    case 'DateTime': return IndexSortable.encodeDateTime(value);
    case 'DateTimeOffset': return IndexSortable.encodeDateTimeOffset(value);
    case 'DateOnly': return IndexSortable.encodeDateOnly(value);
    case 'TimeOnly': return IndexSortable.encodeTimeOnly(value);
    case 'TimeSpan': return IndexSortable.encodeTimeSpan(value);
    default: throw new RangeError(`${kind} is not a RecordScalarKind with a sortable spelling.`);
  }
}

/** The stored value half back to how a person writes it (TermDisplay). Undecodable text is shown as stored. */
export function decodeTermValue(valueType, encoded) {
  try {
    switch (valueType) {
      case 'integer': return String(IndexSortable.decodeSigned(encoded));
      case 'date': return ticksToIso(IndexSortable.decodeDateTime(encoded));
      case 'bool': return encoded === '1' ? 'true' : encoded === '0' ? 'false' : encoded;
      // The "N" form is how it is stored; the hyphenated "D" form is how a GUID is read and typed (encodeTermValue takes either), as the C# explorer shows it.
      case 'guid': return IndexSortable.decodeGuid(encoded);
      default: return encoded;
    }
  } catch {
    return encoded;
  }
}

function ticksToIso(ticks) {
  const p = ticksToParts(ticks);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const frac = p.fraction ? '.' + String(p.fraction).padStart(7, '0').replace(/0+$/, '') : '';
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${frac}Z`;
}
