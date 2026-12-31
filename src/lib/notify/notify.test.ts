import { afterEach, describe, expect, it, vi } from "vitest";
import { configureNotifier, isNotifierConfigured, notify } from "./index";

const sample = { kind: "alert" as const, title: "t", text: "b" };

afterEach(() => {
  configureNotifier(null);
  delete process.env.NOTIFY_WEBHOOK_URL;
  vi.unstubAllGlobals();
});

describe("notify", () => {
  it("drops notifications when nothing is configured", async () => {
    expect(isNotifierConfigured()).toBe(false);
    expect(await notify(sample)).toEqual({
      delivered: false,
      reason: "no_notifier",
    });
  });

  it("delivers through the configured notifier", async () => {
    const seen: unknown[] = [];
    configureNotifier(async (n) => {
      seen.push(n);
    });
    expect(await notify(sample)).toEqual({ delivered: true });
    expect(seen).toEqual([sample]);
  });

  it("reports a throwing notifier instead of throwing", async () => {
    configureNotifier(async () => {
      throw new Error("down");
    });
    expect(await notify(sample)).toEqual({ delivered: false, reason: "down" });
  });

  it("posts JSON to NOTIFY_WEBHOOK_URL", async () => {
    process.env.NOTIFY_WEBHOOK_URL = "https://hooks.example.test/x";
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    expect(await notify(sample)).toEqual({ delivered: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://hooks.example.test/x");
    expect(JSON.parse(String(init.body))).toMatchObject({
      kind: "alert",
      title: "t",
      text: "t\nb",
      body: "b",
    });
  });

  it("reports a non-2xx webhook response", async () => {
    process.env.NOTIFY_WEBHOOK_URL = "https://hooks.example.test/x";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("no", { status: 500 })),
    );
    expect((await notify(sample)).delivered).toBe(false);
  });
});
