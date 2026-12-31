/**
 * GCP Compute Engine provider for the sandbox (see ../vm-provider.ts).
 *
 * Talks to the Compute Engine REST API directly (service-account JWT →
 * OAuth access token). Session bookkeeping lives in SessionManager; this
 * class only knows about VMs.
 */

import { createSign } from "crypto";
// CommonJS package: `utils` is not visible as a named export under native ESM.
import ssh2 from "ssh2";

const { utils: sshUtils } = ssh2;
import { getSandboxSshPrivateKey, getSandboxSshUsername } from "../config";
import { PROVISIONED_MARKER, PROVISION_LOG } from "../ssh-executor";
import type {
  CreateVmOptions,
  SandboxVm,
  SandboxVmState,
  VmProvider,
} from "../vm-provider";

interface VMConfig {
  projectId: string;
  zone: string;
  machineType: string;
  imageFamily: string;
  diskSizeGb: number;
  serviceAccountKey: string;
  network?: string;
  subnetwork?: string;
  /** SSH login user created on the VM (guest agent) - matches SANDBOX_SSH_USERNAME. */
  sshUsername: string;
  /** OpenSSH public key line ("ssh-ed25519 AAAA...") installed for sshUsername. */
  sshPublicKey: string;
}

/** Compute Engine instance resource (the fields used here). */
interface VMInstance {
  name: string;
  status:
    | "PROVISIONING"
    | "STAGING"
    | "RUNNING"
    | "STOPPING"
    | "STOPPED"
    | "TERMINATED"
    | "SUSPENDING"
    | "SUSPENDED"
    | "REPAIRING";
  zone: string;
  machineType: string;
  labels?: Record<string, string>;
  networkInterfaces: Array<{
    networkIP: string;
    accessConfigs?: Array<{ natIP: string }>;
  }>;
  creationTimestamp: string;
}

/** Node.js major installed on sandbox VMs (NodeSource); override with SANDBOX_NODE_MAJOR. */
const DEFAULT_NODE_MAJOR = "22";

/**
 * GCP network tag applied on create. Must match the firewall rule target tag in
 * docs/sandbox-setup.md (`allow-moon-ssh` → `moon-sandbox`).
 */
export const SANDBOX_NETWORK_TAG = "moon-sandbox";

/** GCP label values: lowercase letters, digits, `-` and `_`, max 63 chars. */
function toLabelValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .slice(0, 63);
}

class GcpCompute {
  private config: VMConfig;
  private accessToken: string | null = null;
  /** Epoch ms at which the cached token expires. */
  private tokenExpiryMs = 0;

  constructor(config: VMConfig) {
    this.config = config;
  }

  /**
   * Get or refresh the GCP access token.
   */
  private async getAccessToken(): Promise<string> {
    // Return cached token if still valid (with 5 minute buffer)
    if (this.accessToken && Date.now() < this.tokenExpiryMs - 300_000) {
      return this.accessToken;
    }

    // Parse service account key
    const serviceAccountKey = JSON.parse(
      Buffer.from(this.config.serviceAccountKey, "base64").toString("utf8"),
    );

    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT" };
    const claim = {
      iss: serviceAccountKey.client_email,
      scope: "https://www.googleapis.com/auth/compute",
      aud: "https://oauth2.googleapis.com/token",
      exp: now + 3600,
      iat: now,
    };

    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: this.createJWT(header, claim, serviceAccountKey.private_key),
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      throw new Error(`Failed to get access token: ${response.statusText}`);
    }

    const data = await response.json();
    const token: string = data.access_token;
    this.accessToken = token;
    this.tokenExpiryMs = Date.now() + Number(data.expires_in) * 1000;

    return token;
  }

  /**
   * Create a JWT for GCP OAuth authentication.
   */
  private createJWT(header: object, claim: object, privateKey: string): string {
    const base64url = (input: string | Buffer): string =>
      (typeof input === "string" ? Buffer.from(input, "utf8") : input)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");

    const signatureInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claim))}`;

    const sign = createSign("RSA-SHA256");
    sign.update(signatureInput);
    sign.end();

    return `${signatureInput}.${base64url(sign.sign(privateKey))}`;
  }

  /**
   * Make an authenticated request to the GCP Compute Engine API.
   */
  private async apiRequest(
    path: string,
    options: RequestInit = {},
  ): Promise<Response> {
    const token = await this.getAccessToken();
    const url = `https://compute.googleapis.com/compute/v1${path}`;

    return fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...options.headers,
      },
      signal: AbortSignal.timeout(30_000),
    });
  }

  private instancePath(vmName = ""): string {
    const base = `/projects/${this.config.projectId}/zones/${this.config.zone}/instances`;
    return vmName ? `${base}/${vmName}` : base;
  }

  /**
   * Create a new VM instance.
   */
  async createVM(options: CreateVmOptions): Promise<VMInstance> {
    const { sessionId, useSpot = true, labels = {} } = options;
    const vmName = `sandbox-${sessionId}`;

    console.log(`[VM] Creating VM: ${vmName}`);

    const requestBody = {
      name: vmName,
      tags: {
        items: [SANDBOX_NETWORK_TAG],
      },
      machineType: `zones/${this.config.zone}/machineTypes/${this.config.machineType}`,
      labels: {
        sandbox: "true",
        session: toLabelValue(sessionId),
        ...Object.fromEntries(
          Object.entries(labels).map(([k, v]) => [
            toLabelValue(k),
            toLabelValue(v),
          ]),
        ),
      },
      disks: [
        {
          boot: true,
          autoDelete: true,
          initializeParams: {
            sourceImage: `projects/ubuntu-os-cloud/global/images/family/${this.config.imageFamily}`,
            diskSizeGb: this.config.diskSizeGb.toString(),
            diskType: `zones/${this.config.zone}/diskTypes/pd-balanced`,
          },
        },
      ],
      networkInterfaces: [
        {
          network: this.config.network || "global/networks/default",
          ...(this.config.subnetwork
            ? { subnetwork: this.config.subnetwork }
            : {}),
          accessConfigs: [
            {
              type: "ONE_TO_ONE_NAT",
              name: "External NAT",
            },
          ],
        },
      ],
      scheduling: useSpot
        ? {
            provisioningModel: "SPOT",
            instanceTerminationAction: "STOP",
          }
        : {
            provisioningModel: "STANDARD",
          },
      metadata: {
        items: [
          // The GCP guest agent reads `ssh-keys`, creates the user and installs
          // the key into ~/.ssh/authorized_keys. This is what makes the VM
          // reachable; the startup script only installs tooling.
          {
            key: "ssh-keys",
            value: `${this.config.sshUsername}:${this.config.sshPublicKey} ${this.config.sshUsername}`,
          },
          {
            key: "block-project-ssh-keys",
            value: "true",
          },
          {
            key: "startup-script",
            value: this.getStartupScript(),
          },
        ],
      },
      // No cloud API scopes: nothing running on the sandbox should be able to
      // reach GCP resources with the VM's identity.
      serviceAccounts: [],
    };

    const response = await this.apiRequest(this.instancePath(), {
      method: "POST",
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to create VM: ${error}`);
    }

    // Wait for VM to be ready
    const instance = await this.waitForVM(vmName);

    console.log(
      `[VM] VM created: ${vmName} (IP: ${instance.networkInterfaces[0]?.accessConfigs?.[0]?.natIP})`,
    );

    return instance;
  }

  /**
   * Get VM instance details.
   */
  async getVM(vmName: string): Promise<VMInstance | null> {
    const response = await this.apiRequest(this.instancePath(vmName));

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw new Error(`Failed to get VM: ${response.statusText}`);
    }

    return response.json();
  }

  /**
   * Start a stopped VM.
   */
  async startVM(vmName: string): Promise<VMInstance> {
    console.log(`[VM] Starting VM: ${vmName}`);

    const response = await this.apiRequest(
      `${this.instancePath(vmName)}/start`,
      { method: "POST" },
    );

    if (!response.ok) {
      throw new Error(`Failed to start VM: ${response.statusText}`);
    }

    return this.waitForVM(vmName);
  }

  /**
   * Stop a running VM.
   */
  async stopVM(vmName: string): Promise<void> {
    console.log(`[VM] Stopping VM: ${vmName}`);

    const response = await this.apiRequest(
      `${this.instancePath(vmName)}/stop`,
      { method: "POST" },
    );

    if (response.status === 404) {
      return;
    }

    if (!response.ok) {
      throw new Error(`Failed to stop VM: ${response.statusText}`);
    }

    await this.waitForVMStatus(vmName, "TERMINATED");
  }

  /**
   * Delete a VM instance.
   */
  async deleteVM(vmName: string): Promise<void> {
    console.log(`[VM] Deleting VM: ${vmName}`);

    const response = await this.apiRequest(this.instancePath(vmName), {
      method: "DELETE",
    });

    if (!response.ok && response.status !== 404) {
      throw new Error(`Failed to delete VM: ${response.statusText}`);
    }
  }

  /**
   * Wait for a VM to be in RUNNING state.
   */
  private async waitForVM(
    vmName: string,
    maxWait = 120_000,
  ): Promise<VMInstance> {
    const startTime = Date.now();

    while (Date.now() - startTime < maxWait) {
      const instance = await this.getVM(vmName);

      if (!instance) {
        throw new Error(`VM ${vmName} not found`);
      }

      if (instance.status === "RUNNING") {
        return instance;
      }

      // Wait before polling again
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }

    throw new Error(
      `VM ${vmName} did not reach RUNNING state within ${maxWait}ms`,
    );
  }

  /**
   * Wait for a VM to reach a specific status.
   */
  private async waitForVMStatus(
    vmName: string,
    targetStatus: VMInstance["status"],
    maxWait = 60_000,
  ): Promise<void> {
    const startTime = Date.now();

    while (Date.now() - startTime < maxWait) {
      const instance = await this.getVM(vmName);

      if (!instance) {
        if (targetStatus === "TERMINATED") {
          return; // VM was deleted
        }
        throw new Error(`VM ${vmName} not found`);
      }

      if (instance.status === targetStatus) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }

    throw new Error(
      `VM ${vmName} did not reach ${targetStatus} status within ${maxWait}ms`,
    );
  }

  /**
   * Get startup script for VM initialization.
   * Must be idempotent - GCP re-runs it on every boot, including after
   * a stop/start cycle. The SSH user is created by the guest agent from
   * the `ssh-keys` metadata; here we only make sure it exists before we
   * chown the workspace to it.
   */
  private getStartupScript(): string {
    const user = this.config.sshUsername;
    const nodeMajor =
      process.env.SANDBOX_NODE_MAJOR?.trim() || DEFAULT_NODE_MAJOR;
    const goVersion = process.env.SANDBOX_GO_VERSION?.trim() || "";
    return `#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

# Mirror all output to a world-readable log so sessions can follow progress
# (SSHExecutor.waitForProvisioned tails it). Serial console/journal still get it.
touch ${PROVISION_LOG}
chmod 644 ${PROVISION_LOG}
exec > >(tee -a ${PROVISION_LOG}) 2>&1
echo "[$(date -u +%FT%TZ)] sandbox startup begin"

# 1. Workspace first - this is what SessionManager waits for, and it must not
#    sit behind the multi-minute package install below.
# Ensure the login user exists (guest agent normally creates it from ssh-keys metadata).
id -u ${user} >/dev/null 2>&1 || useradd -m -s /bin/bash ${user}
mkdir -p /workspace/sessions
chown -R ${user}:${user} /workspace

# 2. Tooling (first boot only; the script re-runs on every start).
if [ ! -f ${PROVISIONED_MARKER} ]; then
  apt-get update
  apt-get install -y ca-certificates curl gnupg git build-essential python3 python3-pip docker.io

  # Node.js ${nodeMajor}.x from NodeSource (Ubuntu's nodejs package is far too old).
  curl -fsSL https://deb.nodesource.com/setup_${nodeMajor}.x | bash -
  apt-get install -y nodejs

  # Go: latest stable from go.dev unless SANDBOX_GO_VERSION pins one (Ubuntu's golang-go is far too old).
  GO_VERSION="${goVersion}"
  if [ -z "$GO_VERSION" ]; then
    GO_VERSION="$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -n1)"
  fi
  curl -fsSL "https://go.dev/dl/\${GO_VERSION}.linux-amd64.tar.gz" -o /tmp/go.tgz
  rm -rf /usr/local/go
  tar -C /usr/local -xzf /tmp/go.tgz
  rm -f /tmp/go.tgz
  ln -sf /usr/local/go/bin/go /usr/local/bin/go
  ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt

  # Docker Compose v2 plugin (apt's docker-compose is the EOL v1), plus a legacy shim.
  mkdir -p /usr/local/lib/docker/cli-plugins
  curl -fsSL https://github.com/docker/compose/releases/latest/download/docker-compose-linux-x86_64 \
    -o /usr/local/lib/docker/cli-plugins/docker-compose
  chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  ln -sf /usr/local/lib/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose

  systemctl enable docker
  systemctl start docker
  # docker group membership is effectively root on Linux (socket access). Required
  # for sandbox_exec docker/compose workflows; isolation is the throwaway VM.
  usermod -aG docker ${user}
  # Marker last: everything above must be usable once this exists.
  touch ${PROVISIONED_MARKER}
fi

# Re-runs on every boot (idempotent).
systemctl start docker
usermod -aG docker ${user}

echo "[$(date -u +%FT%TZ)] Sandbox VM initialized: node $(node --version 2>/dev/null || echo ?), $(go version 2>/dev/null || echo 'go ?'), $(docker --version 2>/dev/null || echo 'docker ?')"
`;
  }

  /**
   * List all sandbox VMs (label sandbox=true) in the configured zone.
   */
  async listSandboxVMs(): Promise<VMInstance[]> {
    const response = await this.apiRequest(
      `${this.instancePath()}?filter=${encodeURIComponent("labels.sandbox=true")}`,
    );

    if (!response.ok) {
      throw new Error(`Failed to list VMs: ${response.statusText}`);
    }

    const data = await response.json();
    return data.items || [];
  }
}

/**
 * Derive the OpenSSH public key line from the configured private key so
 * the VM can be provisioned without a separate SANDBOX_SSH_PUBLIC_KEY.
 */
function derivePublicKey(privateKey: string): string {
  const parsed = sshUtils.parseKey(privateKey);
  if (parsed instanceof Error) {
    throw new Error(
      `SANDBOX_SSH_PRIVATE_KEY could not be parsed: ${parsed.message}`,
    );
  }
  return `${parsed.type} ${parsed.getPublicSSH().toString("base64")}`;
}

function toState(status: VMInstance["status"]): SandboxVmState {
  switch (status) {
    case "RUNNING":
      return "running";
    case "STOPPING":
    case "SUSPENDING":
      return "stopping";
    case "STOPPED":
    case "TERMINATED":
    case "SUSPENDED":
      return "stopped";
    default:
      return "pending";
  }
}

function toSandboxVm(vm: VMInstance): SandboxVm {
  return {
    name: vm.name,
    state: toState(vm.status),
    publicIp: vm.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP,
    labels: vm.labels,
    createdAt: vm.creationTimestamp,
  };
}

export function isGcpConfigured(): boolean {
  return Boolean(
    process.env.GCP_PROJECT_ID?.trim() &&
    process.env.GCP_SERVICE_ACCOUNT_KEY?.trim(),
  );
}

/** Create the GCP provider from GCP_* environment variables. */
export function createGcpVmProvider(): VmProvider {
  const config: VMConfig = {
    projectId: process.env.GCP_PROJECT_ID?.trim() || "",
    zone: process.env.GCP_VM_ZONE?.trim() || "us-central1-a",
    machineType: process.env.GCP_VM_MACHINE_TYPE?.trim() || "e2-medium",
    imageFamily: process.env.GCP_VM_IMAGE_FAMILY?.trim() || "ubuntu-2204-lts",
    diskSizeGb: Number(process.env.GCP_VM_DISK_SIZE_GB) || 30,
    serviceAccountKey: process.env.GCP_SERVICE_ACCOUNT_KEY?.trim() || "",
    network: process.env.GCP_VM_NETWORK?.trim() || undefined,
    subnetwork: process.env.GCP_VM_SUBNETWORK?.trim() || undefined,
    sshUsername: getSandboxSshUsername(),
    sshPublicKey: derivePublicKey(getSandboxSshPrivateKey()),
  };

  if (!config.projectId || !config.serviceAccountKey) {
    throw new Error("GCP_PROJECT_ID and GCP_SERVICE_ACCOUNT_KEY are required");
  }

  const compute = new GcpCompute(config);
  return {
    createVM: async (options) => toSandboxVm(await compute.createVM(options)),
    getVM: async (name) => {
      const vm = await compute.getVM(name);
      return vm ? toSandboxVm(vm) : null;
    },
    startVM: async (name) => toSandboxVm(await compute.startVM(name)),
    stopVM: (name) => compute.stopVM(name),
    deleteVM: (name) => compute.deleteVM(name),
    listSandboxVMs: async () =>
      (await compute.listSandboxVMs()).map(toSandboxVm),
  };
}
