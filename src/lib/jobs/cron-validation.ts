/**
 * Minimal cron validation for BullMQ scheduler registration (5-field cron).
 */

const CRON_FIELD = /^(\*|\d+|\*\/\d+)(-(\d+))?(\/\d+)?$/;
const CRON_DOW_NAME =
  /^(SUN|MON|TUE|WED|THU|FRI|SAT)(-(SUN|MON|TUE|WED|THU|FRI|SAT))?$/i;
const CRON_MONTH_NAME =
  /^(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(-(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC))?$/i;

const FIELD_RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseStep(part: string): number | null {
  const slash = part.indexOf("/");
  if (slash === -1) return null;
  const step = Number.parseInt(part.slice(slash + 1), 10);
  return Number.isFinite(step) ? step : null;
}

function validateNumericCronPart(
  part: string,
  min: number,
  max: number,
  envName: string,
  fieldLabel: string,
): void {
  if (part === "*") return;
  for (const segment of part.split(",")) {
    const p = segment.trim();
    const step = parseStep(p);
    if (step !== null && step <= 0) {
      throw new Error(
        `[scheduler] ${envName} ${fieldLabel} step must be > 0 in: ${part}`,
      );
    }
    const base = p.split("/")[0];
    if (base === "*") continue;
    if (CRON_FIELD.test(base) || /^\d+$/.test(base)) {
      const n = Number.parseInt(base, 10);
      if (Number.isFinite(n) && (n < min || n > max)) {
        throw new Error(
          `[scheduler] ${envName} ${fieldLabel} value ${n} out of range ${min}-${max}`,
        );
      }
      const range = base.match(/^(\d+)-(\d+)$/);
      if (range) {
        const lo = Number.parseInt(range[1], 10);
        const hi = Number.parseInt(range[2], 10);
        if (lo < min || hi > max || lo > hi) {
          throw new Error(
            `[scheduler] ${envName} ${fieldLabel} range invalid in: ${part}`,
          );
        }
      }
      continue;
    }
  }
}

function isValidCronField(field: string, fieldIndex = 0): boolean {
  if (field === "*") return true;
  return field.split(",").every((part) => {
    const p = part.trim();
    if (CRON_FIELD.test(p)) return true;
    if (fieldIndex === 4 && CRON_DOW_NAME.test(p)) return true;
    if (fieldIndex === 3 && CRON_MONTH_NAME.test(p)) return true;
    return false;
  });
}

/** Returns trimmed pattern or throws if invalid. */
export function validateCronPattern(pattern: string, envName = "CRON"): string {
  const trimmed = pattern.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `[scheduler] ${envName} must be a 5-field cron expression, got: ${pattern}`,
    );
  }
  const labels = ["minute", "hour", "day-of-month", "month", "day-of-week"];
  parts.forEach((part, index) => {
    if (!isValidCronField(part, index)) {
      throw new Error(
        `[scheduler] ${envName} has invalid field "${part}" in: ${pattern}`,
      );
    }
    if (index < 4) {
      const [min, max] = FIELD_RANGES[index];
      validateNumericCronPart(part, min, max, envName, labels[index]);
    }
    const step = parseStep(part);
    if (step !== null && step <= 0) {
      throw new Error(
        `[scheduler] ${envName} ${labels[index]} step must be > 0 in: ${pattern}`,
      );
    }
  });
  return trimmed;
}

/**
 * Lower bound on scheduler cadence in seconds (best-effort).
 * Supports star-slash-N minute field; defaults to 60s otherwise.
 */
export function parseCronMinIntervalSeconds(pattern: string): number {
  const parts = validateCronPattern(pattern).split(/\s+/);
  const [minute, hour] = parts;
  if (minute.startsWith("*/")) {
    const n = Number.parseInt(minute.slice(2), 10);
    if (Number.isFinite(n) && n > 0) return n * 60;
  }
  if (minute === "*" && hour === "*") return 60;
  if (/^\d+$/.test(minute) && hour === "*") return 3600;
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour)) return 86400;
  return 60;
}
