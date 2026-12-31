/**
 * Cloud-neutral VM contract for the sandbox.
 *
 * The session manager, SSH executor and tools only use this interface. A
 * provider turns it into calls to one cloud (GCP ships in ./providers/gcp).
 * To add another (AWS EC2, Azure, Hetzner, a local hypervisor), implement
 * `VmProvider` and call `registerVmProvider` before the first sandbox use,
 * then set SANDBOX_VM_PROVIDER to its name.
 *
 * What a provider must guarantee:
 *  - the VM is reachable over SSH on `publicIp` for the configured sandbox
 *    user and key (see getSandboxSshUsername / getSandboxSshPrivateKey);
 *  - VMs it creates are tagged so `listSandboxVMs` returns only sandbox VMs;
 *  - `createVM` and `startVM` resolve once the VM is running.
 */

import { createGcpVmProvider, isGcpConfigured } from "./providers/gcp";

export type SandboxVmState = "pending" | "running" | "stopping" | "stopped";

export interface SandboxVm {
  name: string;
  state: SandboxVmState;
  /** Address the host connects to over SSH. Absent while not running. */
  publicIp?: string;
  labels?: Record<string, string>;
  /** ISO timestamp. */
  createdAt: string;
}

export interface CreateVmOptions {
  sessionId: string;
  /** Use cheaper preemptible capacity when the provider has it. */
  useSpot?: boolean;
  labels?: Record<string, string>;
}

export interface VmProvider {
  createVM(options: CreateVmOptions): Promise<SandboxVm>;
  /** Null when the VM does not exist. */
  getVM(name: string): Promise<SandboxVm | null>;
  startVM(name: string): Promise<SandboxVm>;
  stopVM(name: string): Promise<void>;
  deleteVM(name: string): Promise<void>;
  /** Every VM this provider created for the sandbox, in any state. */
  listSandboxVMs(): Promise<SandboxVm[]>;
}

export interface VmProviderDefinition {
  /** True when the provider's own credentials and settings are present. */
  isConfigured: () => boolean;
  create: () => VmProvider;
}

const DEFAULT_VM_PROVIDER = "gcp";

const providers = new Map<string, VmProviderDefinition>([
  ["gcp", { isConfigured: isGcpConfigured, create: createGcpVmProvider }],
]);

export function registerVmProvider(
  name: string,
  definition: VmProviderDefinition,
): void {
  providers.set(name.trim().toLowerCase(), definition);
}

export function getVmProviderName(
  raw: string | undefined = process.env.SANDBOX_VM_PROVIDER,
): string {
  return raw?.trim().toLowerCase() || DEFAULT_VM_PROVIDER;
}

/** False for an unknown provider name (fail closed). */
export function isVmProviderConfigured(): boolean {
  return providers.get(getVmProviderName())?.isConfigured() ?? false;
}

export function createVmProvider(): VmProvider {
  const name = getVmProviderName();
  const definition = providers.get(name);
  if (!definition) {
    throw new Error(
      `Unknown SANDBOX_VM_PROVIDER "${name}". Registered: ${[...providers.keys()].join(", ")}`,
    );
  }
  return definition.create();
}
