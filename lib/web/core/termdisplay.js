// Turns a stored index term into something a person reads, and a person's typing back into a stored prefix (port of TermDisplay).
// The model's engine stored numbers and dates in order-preserving encodings; this index stores value terms as plain decimal strings and
// ISO instants (SPEC), so the decoding half is mostly grouping — but the CONTRACT is the model's: format() never throws and returns the
// term unchanged when it is text, when the field's kind is unknown, or when the term does not read; toStoredPrefix() inverts what
// format() writes, so a reader filtering a listing types what they were shown.
// A PREFIX ON A NUMBER MEANS WHAT THE STORED ORDER MEANS: terms are ordinal strings, so typing "10" finds 10, 100, 1000… — the honest
// reading of "prefix" over an ordinal index, stated because the alternative would read every term before showing the first row.

/**
 * 'integer' | 'date' | 'text' for a field: a session FieldInfo says so itself (`valueType`); a bare path falls back to the field's
 * name.
 */
export function termKindOf(field) {
  if (field && typeof field === 'object') {
    if (field.valueType === 'integer') return 'integer';
    if (field.valueType === 'date') return 'date';
    if (field.valueType === 'string' || field.valueType === 'bool') return 'text';
    field = field.path;
  }
  const fieldPath = field;
  if (fieldPath === 'Size' || fieldPath === 'Level') return 'integer';
  if (fieldPath === 'ModifiedUtc' || fieldPath === 'mtime' || /(^|\.)(mtime|modified|created)(Utc)?$/i.test(fieldPath ?? '')) return 'date';
  return 'text';
}

const GROUPED = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** The stored term as a person would write it, or the term itself when it is already readable. */
export function formatTerm(kind, term) {
  if (typeof term !== 'string' || term.length === 0) return term;
  try {
    if (kind === 'integer') {
      // Grouped, because these are sizes and counts and a reader is comparing magnitudes. Level 2147483647 is the FILE level; say so.
      if (!/^-?\d+$/.test(term)) return term;
      if (term === '2147483647') return 'file';
      const n = Number(term);
      return Number.isSafeInteger(n) ? GROUPED.format(n) : term;
    }
    if (kind === 'date') {
      const when = new Date(term);
      if (Number.isNaN(when.getTime())) return term;
      // ISO-ordered, so a sorted column reads in chronological order; seconds are the useful precision in a list of instants.
      return when.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
    }
    return term;
  } catch {
    return term;   // a term that will not decode is still a term the index holds
  }
}

/** What a reader's typing means as a stored prefix, or the typing itself when the field needs no translation. */
export function toStoredPrefix(kind, typed) {
  if (typeof typed !== 'string' || typed.length === 0) return typed;
  try {
    if (kind === 'integer') {
      if (typed.trim().toLowerCase() === 'file') return '2147483647';
      const stripped = typed.replace(/[,\s_]/g, '');
      return /^-?\d*$/.test(stripped) ? stripped : typed;
    }
    if (kind === 'date') return typed.trim().replace(' ', 'T');
    return typed;
  } catch {
    return typed;
  }
}
