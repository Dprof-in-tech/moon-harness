import { describe, expect, it, vi } from "vitest";
import { runAlertChecks, type AlertRunnerDeps } from "@/lib/alerts/runner";
import type { AlertCheckDefinition } from "@/lib/domain-pack/types";

const check = (
  id: string,
  run: AlertCheckDefinition["run"],
  cooldownSeconds?: number,
): AlertCheckDefinition => ({
  id,
  description: id,
  cron: "*/5 * * * *",
  cooldownSeconds,
  run,
});

function makeDeps(cooling: string[] = []): AlertRunnerDeps & {
  sent: string[];
  cooldowns: Array<[string, number]>;
} {
  const sent: string[] = [];
  const cooldowns: Array<[string, number]> = [];
  return {
    sent,
    cooldowns,
    isCoolingDown: async (id) => cooling.includes(id),
    setCooldown: async (id, ttl) => {
      cooldowns.push([id, ttl]);
    },
    send: async (message) => {
      sent.push(message);
    },
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  };
}

describe("runAlertChecks", () => {
  it("sends once and sets the cooldown when a check triggers", async () => {
    const deps = makeDeps();
    const result = await runAlertChecks(
      [
        check(
          "stuck",
          async () => ({ triggered: true, message: "3 stuck" }),
          120,
        ),
      ],
      deps,
    );
    expect(result.stuck).toEqual({ triggered: true, data: undefined });
    expect(deps.sent).toEqual(["3 stuck"]);
    expect(deps.cooldowns).toEqual([["stuck", 120]]);
  });

  it("stays quiet when nothing triggers", async () => {
    const deps = makeDeps();
    const result = await runAlertChecks(
      [check("quiet", async () => ({ triggered: false }))],
      deps,
    );
    expect(result.quiet?.triggered).toBe(false);
    expect(deps.sent).toEqual([]);
    expect(deps.cooldowns).toEqual([]);
  });

  it("does not run a check that is cooling down", async () => {
    const deps = makeDeps(["noisy"]);
    const run = vi.fn(async () => ({ triggered: true, message: "again" }));
    const result = await runAlertChecks([check("noisy", run)], deps);
    expect(run).not.toHaveBeenCalled();
    expect(result.noisy).toEqual({ triggered: false, reason: "cooldown" });
  });

  it("runs only the requested checks", async () => {
    const deps = makeDeps();
    const a = vi.fn(async () => ({ triggered: false }));
    const b = vi.fn(async () => ({ triggered: false }));
    const result = await runAlertChecks([check("a", a), check("b", b)], deps, [
      "b",
    ]);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalled();
    expect(result.a?.reason).toBe("skipped");
  });

  it("isolates a failing check and sets no cooldown when delivery fails", async () => {
    const deps = makeDeps();
    deps.send = async () => {
      throw new Error("notifier down");
    };
    const result = await runAlertChecks(
      [
        check("boom", async () => {
          throw new Error("query failed");
        }),
        check("undelivered", async () => ({ triggered: true, message: "x" })),
      ],
      deps,
    );
    expect(result.boom?.error).toBe("query failed");
    expect(result.undelivered?.error).toBe("notifier down");
    expect(deps.cooldowns).toEqual([]);
  });

  it("does not notify when a triggered check has no message", async () => {
    const deps = makeDeps();
    const result = await runAlertChecks(
      [check("silent", async () => ({ triggered: true }))],
      deps,
    );
    expect(result.silent?.reason).toBe("no_message");
    expect(deps.sent).toEqual([]);
  });
});
