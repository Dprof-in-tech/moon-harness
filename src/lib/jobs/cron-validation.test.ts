import { describe, expect, it } from "vitest";
import {
  parseCronMinIntervalSeconds,
  validateCronPattern,
} from "@/lib/jobs/cron-validation";

describe("validateCronPattern", () => {
  it("accepts standard 5-field cron", () => {
    expect(validateCronPattern("*/2 * * * *")).toBe("*/2 * * * *");
  });

  it("rejects invalid expressions", () => {
    expect(() => validateCronPattern("not a cron")).toThrow();
    expect(() => validateCronPattern("* * *")).toThrow();
  });

  it("accepts day-of-week names", () => {
    expect(validateCronPattern("0 9 * * MON")).toBe("0 9 * * MON");
  });
});

describe("parseCronMinIntervalSeconds", () => {
  it("parses */N minute cadence", () => {
    expect(parseCronMinIntervalSeconds("*/2 * * * *")).toBe(120);
  });
});
