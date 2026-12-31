import { afterEach, describe, expect, it } from "vitest";
import {
  createVmProvider,
  getVmProviderName,
  isVmProviderConfigured,
  registerVmProvider,
  type VmProvider,
} from "@/lib/sandbox/vm-provider";

const fake: VmProvider = {
  createVM: async () => ({ name: "vm", state: "running", createdAt: "" }),
  getVM: async () => null,
  startVM: async () => ({ name: "vm", state: "running", createdAt: "" }),
  stopVM: async () => {},
  deleteVM: async () => {},
  listSandboxVMs: async () => [],
};

describe("vm provider registry", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("defaults to gcp", () => {
    expect(getVmProviderName(undefined)).toBe("gcp");
    expect(getVmProviderName("  AWS ")).toBe("aws");
  });

  it("gcp is unconfigured without its credentials", () => {
    delete process.env.SANDBOX_VM_PROVIDER;
    delete process.env.GCP_PROJECT_ID;
    delete process.env.GCP_SERVICE_ACCOUNT_KEY;
    expect(isVmProviderConfigured()).toBe(false);
  });

  it("an unknown provider is unconfigured and cannot be created", () => {
    process.env.SANDBOX_VM_PROVIDER = "nope";
    expect(isVmProviderConfigured()).toBe(false);
    expect(() => createVmProvider()).toThrow(/Unknown SANDBOX_VM_PROVIDER/);
  });

  it("uses a registered provider when selected", () => {
    registerVmProvider("Fake", {
      isConfigured: () => true,
      create: () => fake,
    });
    process.env.SANDBOX_VM_PROVIDER = "fake";
    expect(isVmProviderConfigured()).toBe(true);
    expect(createVmProvider()).toBe(fake);
  });
});
