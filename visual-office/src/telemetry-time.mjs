const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})(?![\s\S])/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Parse a full ISO timestamp. Date.parse alone also accepts arbitrary comments and short numeric strings. */
export function parseIsoTimestamp(value) {
  if (typeof value !== "string" || value.length > 40) return NaN;
  const match = ISO_TIMESTAMP.exec(value);
  if (!match) return NaN;
  const [, y, m, d] = match;
  const year = Number(y), month = Number(m), day = Number(d);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : MONTH_DAYS[month - 1];
  if (!days || day < 1 || day > days) return NaN;
  return Date.parse(value);
}
