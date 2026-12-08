export const MODEL_PATTERN = /^[a-zA-Z][a-zA-Z0-9._-]{1,39}$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;
const SECRET_PREFIX = /(?:^|[-_.])(?:(?:sk|pk|rk|gh[pousr]|xox[abprs]|akia)[-_]|github_pat_|glpat-|npm_)/i;
const AWS_KEY = /^(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{12,}$/i;
const LONG_HEX = /[0-9a-f]{32}/i;

export function cleanModel(value) {
  return typeof value === "string" && MODEL_PATTERN.test(value) &&
    !UUID.test(value) && !SECRET_PREFIX.test(value) && !LONG_HEX.test(value) &&
    !value.split(/[-_.]+/).some((part) => AWS_KEY.test(part)) ? value : null;
}
