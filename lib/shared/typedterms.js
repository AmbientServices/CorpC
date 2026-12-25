// The typed values found in text (the engine's TextTypedTermScanner, ported line for line; DESIGN.TextSearch.md, "Typed terms found in text"): the
// integers, reals, dates, times and booleans a word-split or autodetect string holds, each at the word position of its span's first
// word. Held to ../../../conformance/text/typed-terms.json (test/unit/typedterms.test.js), as the engine is.
//
// Pitch: a log search compares and matches typed values inside strings ("error 404", "took 36:00", "\"true\""), as the engine's conditions do; testing an
// entry in the browser needs the same reading of a string the engine's indexer makes.
// Pledge: `typedTermsOf(text, { booleans })` → `{ int: [[value, position]], real, date: [['YYYY-MM-DD', position]], time: [[ticks, position]], bool }`,
// exactly the engine's terms for the same text (a time as its length from midnight in 100 ns ticks; an integer as a Number, exact to 2^53). The words
// are the shared tokenizer's (parseTokens), each with the gap of characters before it, which is what the scanner reads.
// Plan: the scanner's twelve-word window over the words, processing the head when the window fills and the rest at the end; bounded by the text.

import { parseTokens } from './tokenizer.js';

const WINDOW = 12;
const MAX_INTEGER_DIGITS = 19;
const MAX_REAL_DIGITS = 40;
const MAX_FRACTION_DIGITS = 7;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const TICKS_PER_SECOND = 10_000_000;

const isAsciiDigit = (c) => c >= '0' && c <= '9';
const isAllDigits = (w) => w.length > 0 && [...w].every(isAsciiDigit);
const hasDigit = (w) => [...w].some(isAsciiDigit);
const isWhite = (c) => /\s/u.test(c);

// The gap before a word: what came between the last word and it (FullTextWordSplitter's WordGap).
function gapOf(text) {
  let nonSpace = 0;
  let firstNonSpace = '\0';
  let hasWhitespace = false;
  for (const c of text) {
    if (isWhite(c)) { hasWhitespace = true; continue; }
    if (nonSpace === 0) firstNonSpace = c;
    ++nonSpace;
  }
  const last = text.length > 0 ? text[text.length - 1] : '\0';
  const beforeLast = text.length > 1 ? text[text.length - 2] : '\0';
  return {
    length: text.length, nonSpace, firstNonSpace, last, beforeLast, hasWhitespace,
    isSingle: (c) => text.length === 1 && last === c,
    isSpaceWithAtMostOne: (c) => hasWhitespace && (nonSpace === 0 || (nonSpace === 1 && firstNonSpace === c)),
    isEmptyOrSpace: nonSpace === 0,
  };
}

/** The typed values `text` holds, as the engine's indexer finds them (see the Pledge). */
export function typedTermsOf(text, options = {}) {
  const booleans = options.booleans ?? true;
  const found = { int: [], real: [], date: [], time: [], bool: [] };
  if (typeof text !== 'string' || text.length === 0) return found;
  const tokens = [];
  let end = 0;
  let position = 0;
  for (const t of parseTokens(text)) {
    tokens.push({ word: t.word, gap: gapOf(text.slice(end, t.start)), position: position++, allDigits: isAllDigits(t.word) });
    end = t.start + t.length;
  }
  const window = [];
  let previous = null;
  const at = (i) => window[i];
  const emit = (kind, value, pos) => found[kind].push([value, pos]);

  function emitDate(year, month, day, pos) {
    if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return;
    const days = new Date(Date.UTC(2000, month, 0)).getUTCDate();   // the month's days in a leap year…
    const inMonth = month === 2 ? ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28) : days;   // …and February by its year
    if (day > inMonth) return;
    emit('date', `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, pos);
  }

  function integers(head, negative) {
    const w = head.word;
    for (let i = 0; i < w.length;) {
      if (!isAsciiDigit(w[i])) { ++i; continue; }
      let e = i;
      while (e < w.length && isAsciiDigit(w[e])) ++e;
      if (e - i <= MAX_INTEGER_DIGITS) {
        const big = BigInt(w.slice(i, e));
        if (big <= 9223372036854775807n) emit('int', Number(negative && i === 0 ? -big : big), head.position);
      }
      i = e;
    }
  }

  function emitReal(whole, fraction, negative, pos) {
    const value = Number(fraction.length === 0 ? whole : `${whole}.${fraction}`);
    if (Number.isFinite(value)) emit('real', negative ? -value : value, pos);
  }

  function readGrouped(words, group, mark) {
    const last = at(words - 1).gap.last;
    for (let i = 1; i < words - 1; ++i) if (at(i).gap.last !== group) return null;
    const hasFraction = last === mark;
    if (!hasFraction && last !== group) return null;
    const wholeWords = hasFraction ? words - 1 : words;
    if (!(hasFraction && wholeWords === 1)) {
      if (at(0).word.length < 1 || at(0).word.length > 3) return null;
      for (let i = 1; i < wholeWords; ++i) if (at(i).word.length !== 3) return null;
    }
    let whole = '';
    for (let i = 0; i < wholeWords; ++i) whole += at(i).word;
    const fraction = hasFraction ? at(words - 1).word : '';
    return whole.length + fraction.length <= MAX_REAL_DIGITS ? { whole, fraction } : null;
  }

  function reals(negative) {
    let words = 1;
    while (words < window.length && at(words).allDigits && (at(words).gap.isSingle(',') || at(words).gap.isSingle('.'))) ++words;
    const head = at(0);
    if (words === 1) {
      if (head.word.length <= MAX_REAL_DIGITS) emitReal(head.word, '', negative, head.position);
      return;
    }
    const us = readGrouped(words, ',', '.');
    const eu = readGrouped(words, '.', ',');
    if (us) emitReal(us.whole, us.fraction, negative, head.position);
    if (eu && (!us || eu.whole !== us.whole || eu.fraction !== us.fraction)) emitReal(eu.whole, eu.fraction, negative, head.position);
  }

  const monthOf = (w) => {
    if (w.length < 3) return null;
    for (let i = 0; i < MONTHS.length; ++i) {
      if (w === MONTHS[i] || (w.length === 3 && MONTHS[i].startsWith(w)) || (w === 'sept' && i === 8)) return i + 1;
    }
    return null;
  };
  const skipOrdinal = (index) => (index < window.length && at(index).gap.length === 0 && ['st', 'nd', 'rd', 'th'].includes(at(index).word) ? index + 1 : index);
  const num = (digits) => Number(digits);

  function dayFirstWithMonthName() {
    const next = skipOrdinal(1);
    if (next + 1 >= window.length) return;
    const monthWord = at(next);
    const yearWord = at(next + 1);
    const month = monthOf(monthWord.word);
    if (month === null || !yearWord.allDigits || yearWord.word.length !== 4 || at(0).word.length > 2) return;
    const spaced = monthWord.gap.hasWhitespace && monthWord.gap.nonSpace === 0 && yearWord.gap.isSpaceWithAtMostOne(',');
    const dashed = monthWord.gap.isSingle('-') && yearWord.gap.isSingle('-');
    if (spaced || dashed) emitDate(num(yearWord.word), month, num(at(0).word), at(0).position);
  }

  function numericDates() {
    dayFirstWithMonthName();
    if (window.length < 3) return;
    const [first, second, third] = [at(0), at(1), at(2)];
    if (!second.allDigits || !third.allDigits) return;
    const sep = second.gap.last;
    if (!(sep === '-' || sep === '/' || sep === '.') || !second.gap.isSingle(sep) || !third.gap.isSingle(sep)) return;
    if (first.word.length === 4 && second.word.length <= 2 && third.word.length <= 2) emitDate(num(first.word), num(second.word), num(third.word), first.position);
    else if (first.word.length <= 2 && second.word.length <= 2 && third.word.length === 4) {
      const year = num(third.word), a = num(first.word), b = num(second.word);
      emitDate(year, a, b, first.position);
      if (a !== b) emitDate(year, b, a, first.position);
    }
  }

  function monthFirstDate(month) {
    if (window.length < 3) return;
    const dayWord = at(1);
    if (!dayWord.allDigits || dayWord.word.length > 2 || !dayWord.gap.isSpaceWithAtMostOne('.')) return;
    const next = skipOrdinal(2);
    if (next >= window.length) return;
    const yearWord = at(next);
    if (!yearWord.allDigits || yearWord.word.length !== 4 || !(yearWord.gap.isSpaceWithAtMostOne(',') || yearWord.gap.isSingle(','))) return;
    emitDate(num(yearWord.word), month, num(dayWord.word), at(0).position);
  }

  function times(head) {
    if (window.length < 2 || head.word.length > 4) return;
    const minutes = at(1);
    if (!minutes.gap.isSingle(':') || !minutes.allDigits || minutes.word.length !== 2) return;
    let hours = num(head.word);
    const minute = num(minutes.word);
    if (minute > 59) return;
    let next = 2;
    let second = 0;
    let fraction = 0;
    if (next < window.length && at(next).gap.isSingle(':') && at(next).allDigits && at(next).word.length === 2) {
      second = num(at(next).word);
      if (second > 59) return;
      ++next;
      if (next < window.length && at(next).gap.isSingle('.') && at(next).allDigits && at(next).word.length <= MAX_FRACTION_DIGITS) {
        fraction = num(at(next).word) * 10 ** (MAX_FRACTION_DIGITS - at(next).word.length);
        ++next;
      }
    }
    if (next < window.length && at(next).gap.isEmptyOrSpace && (at(next).word === 'am' || at(next).word === 'pm') && hours >= 1 && hours <= 12) {
      hours = at(next).word === 'am' ? hours % 12 : (hours % 12) + 12;
    }
    emit('time', ((hours * 60 + minute) * 60 + second) * TICKS_PER_SECOND + fraction, head.position);
  }

  function processHead() {
    const head = at(0);
    if (hasDigit(head.word)) {
      const negative = head.gap.last === '-' && (head.gap.length === 1 ? previous === null : isWhite(head.gap.beforeLast) || head.gap.beforeLast === '(');
      integers(head, negative);
      const continuesNumber = previous !== null && previous.allDigits && head.allDigits && (head.gap.isSingle(',') || head.gap.isSingle('.'));
      if (head.allDigits && !continuesNumber) reals(negative);
      if (head.allDigits) numericDates();
      const continuesTime = previous !== null && previous.allDigits && head.gap.isSingle(':');
      if (head.allDigits && !continuesTime) times(head);
    } else {
      const month = monthOf(head.word);
      if (month !== null) monthFirstDate(month);
      else if (booleans && (head.word === 'true' || head.word === 'false')) emit('bool', head.word.length === 4, head.position);
    }
    previous = head;
    window.shift();
  }

  for (const token of tokens) {
    if (window.length === WINDOW) processHead();
    window.push(token);
  }
  while (window.length > 0) processHead();
  return found;
}

/** A time's ticks as StoredTime writes a duration: ISO 8601 with days the largest unit (`P1DT12H`, `PT5M`, `PT0S`). */
export function isoDuration(ticks) {
  if (ticks === 0) return 'PT0S';
  const negative = ticks < 0;
  let rest = Math.abs(ticks);
  const days = Math.floor(rest / (86400 * TICKS_PER_SECOND));
  rest -= days * 86400 * TICKS_PER_SECOND;
  const hours = Math.floor(rest / (3600 * TICKS_PER_SECOND));
  rest -= hours * 3600 * TICKS_PER_SECOND;
  const minutes = Math.floor(rest / (60 * TICKS_PER_SECOND));
  rest -= minutes * 60 * TICKS_PER_SECOND;
  const seconds = rest / TICKS_PER_SECOND;
  let time = '';
  if (hours) time += `${hours}H`;
  if (minutes) time += `${minutes}M`;
  if (seconds) time += `${Number(seconds.toFixed(7))}S`;
  return `${negative ? '-' : ''}P${days ? `${days}D` : ''}${time ? `T${time}` : ''}`;
}
