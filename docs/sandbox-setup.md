# Sandbox VM Execution System

Moon's sandbox system allows the AI to execute commands, run scripts, and manage services on an isolated GCP VM. This enables hands-on work like running a project's tests or reproducing a bug.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│  Moon (Vercel / Next.js)                                │
│                                                         │
│  ┌───────────┐    ┌──────────────────────────────────┐  │
│  │ AI Agent  │───▶│ Sandbox Manager                  │  │
│  │           │    │ - VM lifecycle (GCP API)         │  │
│  │ tools:    │    │ - SSH exec (ssh2, streamed)      │  │
│  │ - exec    │    │ - Session isolation              │  │
│  │ - read    │    │ - Safety rails                   │  │
│  │ - write   │    └──────────┬───────────────────────┘  │
│  │ - list    │               │                          │
│  │ - status  │               │ SSH                      │
│  │ - wait    │               │                          │
│  └───────────┘               │                          │
└──────────────────────────────┼──────────────────────────┘
                               │
                               ▼
                    ┌──────────────────────┐
                    │  GCP e2-medium spot  │
                    │  2 vCPU, 4 GB RAM    │
                    │                      │
                    │  /workspace          │
                    │   └ sessions/        │
                    │      ├ session-abc/  │
                    │      └ session-xyz/  │
                    │                      │
                    │  Tooling (startup):  │
                    │   Docker, Node, Go,  │
                    │   Python, git        │
                    │                      │
                    │  Repos/services are  │
                    │  cloned/started per  │
                    │  session via tools   │
                    └──────────────────────┘
```

## What You Can Do

The sandbox provides eight core AI tools (plus an optional Phase 2 fix-loop tool):

- **`sandbox_exec`** — Execute shell commands (run scripts, start services, test code)
- **`sandbox_read`** — Read files from the VM
- **`sandbox_write`** — Write files to the VM
- **`sandbox_list`** — List files and directories
- **`sandbox_status`** — Check VM status, `provisioned` flag, running services (read-only; never starts a VM)
- **`sandbox_wait_ready`** — Block until a fresh VM has finished installing Docker/Node/Go/Python, streaming the provisioning log
- **`sandbox_stop`** — Stop the VM when done for now; workspace kept, restarts on next use
- **`sandbox_destroy`** — Delete VM + workspace (irreversible; only on explicit request)
- **`sandbox_seed_repo`** _(Phase 2, env-gated)_ — Host-clones an allowlisted private repo, SFTP-pushes a bundle, VM materializes a checkout with `origin/<base>`. Call before editing; **never** `git clone` private GitHub URLs on the VM.
- **`sandbox_draft_pr`** _(Phase 2, env-gated)_ — Bundle commits from the session workspace, push from the Moon host, and open a **draft** GitHub PR on `owner/name` only; never merge. GitHub token never enters the VM. See [Phase 2 fix loop](#phase-2-fix-loop) below.

### Live output

Command output is streamed to the web chat as it happens. `sandbox_exec` and
`sandbox_wait_ready` emit `tool_output` SSE events (start → chunks coalesced
every ~150 ms → done with exit code), and the chat UI renders each run as a
collapsible terminal block above the answer, following the tail while it runs.
Runs are per-turn UI state and are not persisted with the message.

## VM providers

The sandbox talks to a cloud through the `VmProvider` interface in
`src/lib/sandbox/vm-provider.ts` (create, get, start, stop, delete, list).
GCP Compute Engine ships as the default. To use another cloud, implement the
interface, register it before the first sandbox use, and select it:

```ts
import { registerVmProvider } from "moon-harness";

registerVmProvider("aws", {
  isConfigured: () => Boolean(process.env.AWS_REGION),
  create: () => myEc2Provider, // implements VmProvider
});
```

```
SANDBOX_VM_PROVIDER=aws
```

A provider must return VMs reachable over SSH at `publicIp` for
`SANDBOX_SSH_USERNAME` with the key in `SANDBOX_SSH_PRIVATE_KEY`, and must
tag the VMs it creates so `listSandboxVMs` returns only sandbox VMs (orphan
cleanup deletes what that call returns and no session owns).

The rest of this guide covers the GCP provider.

## GCP Setup Guide

### Prerequisites

- GCP project with billing enabled
- `gcloud` CLI installed and authenticated
- SSH key pair for VM access

### Step 1: Create Service Account

1. Go to [GCP IAM & Admin](https://console.cloud.google.com/iam-admin/serviceaccounts)
2. Click **Create Service Account**
3. Name: `moon-sandbox`
4. Description: "Service account for Moon sandbox VM management"
5. Click **Create and Continue**
6. Grant roles:
   - **Compute Admin** (roles/compute.admin)
   - **Service Account User** (roles/iam.serviceAccountUser)
7. Click **Continue** → **Done**

### Step 2: Generate Service Account Key

1. Click on the `moon-sandbox` service account
2. Go to **Keys** tab
3. Click **Add Key** → **Create new key**
4. Select **JSON**
5. Click **Create**
6. Save the JSON file (you'll need this later)

### Step 3: Encode the Key

```bash
# Base64 encode the service account key
cat moon-sandbox-xxxxx.json | base64 | pbcopy
```

This copies the encoded key to your clipboard.

### Step 4: Create SSH Key Pair

```bash
# Generate SSH key pair (ed25519 or rsa both work)
ssh-keygen -t ed25519 -C "moon-sandbox" -N "" -f ~/.ssh/moon-sandbox

# Base64-encode the private key for SANDBOX_SSH_PRIVATE_KEY
base64 < ~/.ssh/moon-sandbox | pbcopy
```

You do **not** need to hand the public key to GCP: Moon derives it from the
private key and passes it in each VM's `ssh-keys` instance metadata, so the GCP
guest agent creates the `SANDBOX_SSH_USERNAME` user and installs the key on
first boot. (Project-wide SSH keys are blocked on sandbox VMs.)

### Step 5: Configure Firewall Rules

Moon tags every sandbox VM with **`moon-sandbox`** on create (the GCP provider in
`src/lib/sandbox/providers/gcp.ts`). Your firewall rule **must** use the same
target tag or SSH from Moon will be blocked.

1. Go to [VPC Network → Firewall](https://console.cloud.google.com/networking/firewalls/list)
2. Click **Create Firewall Rule**
3. Name: `allow-moon-ssh`
4. Direction: Ingress
5. Action: Allow
6. Targets: **Specified target tags**
7. Target tags: `moon-sandbox` (must match the tag Moon applies)
8. Source IP ranges: **restrict to Moon's egress IP(s)** or your office/VPN
   CIDR — do **not** leave `0.0.0.0/0` open in production. If Moon runs on
   Vercel, use [Vercel's static egress IPs](https://vercel.com/docs/security/secure-compute#static-ips);
   for Docker/self-hosted, use that deployment's outbound NAT address(es).
9. Protocols and ports: **tcp:22**
10. Click **Create**

**Follow-up (not in Phase 1 MVP):** drop the public IP and reach VMs via
[IAP TCP forwarding](https://cloud.google.com/iap/docs/using-tcp-forwarding)
only. That requires SSH client changes in Moon and is not wired up yet; public
IP + tag-scoped firewall is the current model.

### Step 6: Set Environment Variables

Add to your `.env.local`:

```bash
# GCP Configuration
GCP_PROJECT_ID=your-gcp-project-id
GCP_SERVICE_ACCOUNT_KEY=<base64-encoded-service-account-key>
GCP_VM_ZONE=us-central1-a
GCP_VM_MACHINE_TYPE=e2-medium
GCP_VM_IMAGE_FAMILY=ubuntu-2204-lts
GCP_VM_DISK_SIZE_GB=30
GCP_VM_NETWORK=global/networks/default
SANDBOX_NODE_MAJOR=22          # Node.js major (NodeSource)
SANDBOX_GO_VERSION=            # e.g. go1.25.1; empty = latest stable

# SSH Configuration
SANDBOX_SSH_PRIVATE_KEY=<base64-encoded-private-key>
SANDBOX_SSH_USERNAME=moon

# Session Management
SANDBOX_IDLE_TIMEOUT_MS=3600000  # stop VM after 1 hour idle
SANDBOX_MAX_SESSION_DURATION_MS=86400000  # delete session + VM after 24 hours
SANDBOX_CLEANUP_CRON=0 * * * *  # hourly, UTC

# Safety Limits
SANDBOX_COMMAND_TIMEOUT_MS=300000  # cap for one sandbox_exec (5 minutes)

# Phase 2 fix loop (optional — draft PR only, owner/name allowlist; L1 trust)
SANDBOX_FIX_LOOP_ENABLED=true
SANDBOX_GITHUB_TOKEN=<github-pat-with-repo-push>
# Optional trust override (default: L1 when sandbox VM env set, else L0; invalid values fail closed to L0)
# MOON_TRUST_LEVEL=L0|L1|L2|L3
```

The sandbox tools are only registered when `GCP_PROJECT_ID`,
`GCP_SERVICE_ACCOUNT_KEY` and `SANDBOX_SSH_PRIVATE_KEY` are all set; without
them Moon runs normally with no sandbox capability. They are exposed on the
web chat path only. The MCP endpoint deliberately has no sandbox access.

### Step 7: Install Dependencies

```bash
pnpm install
```

This installs the `ssh2` package required for SSH execution.

### Step 8: First Run

When you first use the sandbox tools, Moon will:

1. Create a GCP VM instance (e2-medium spot) tagged `moon-sandbox`, with your SSH key in its metadata
2. Wait for it to reach RUNNING (~30-60 seconds), then retry SSH until sshd is up
3. Create your workspace directory
4. Execute your command

**Note:** The first run takes longer because the VM needs to boot; the startup
script installs Docker/Node/Go/Python in the background, so tooling may still be
arriving for the first couple of minutes. Use `sandbox_wait_ready` to block until
the provision marker appears. Parallel tool calls in one turn share a single VM
per user (serialized per user via Redis across Moon instances).

### Request timeouts (chat API)

Cold VM create + `sandbox_wait_ready` can take **several minutes** (boot ~1–2
min, first-boot package install up to ~10 min). The web chat route sets
`maxDuration = 800` seconds so a single turn can finish provisioning on
long-running hosts (Docker/standalone). On **serverless** platforms with a
shorter per-invocation cap (e.g. Vercel Hobby), a cold create followed by
`wait_ready` may still be **killed mid-provision** — expect to retry after the
VM exists, or run Moon as a long-lived container where the limit does not apply.
Do not assume a 10–60 s serverless window is enough for first boot.

## VM Setup Script

Every VM boots with a startup script generated by `VMManager.getStartupScript()`.
It is idempotent (GCP re-runs it on each start): it creates the workspace
first, then on first boot installs Docker (apt) + Compose v2 plugin, Node.js
from NodeSource (`SANDBOX_NODE_MAJOR`, default 22), Go from go.dev (latest
stable, or `SANDBOX_GO_VERSION` to pin), Python and git — Ubuntu's own
`nodejs`/`golang-go` packages are years out of date — adds the SSH user to the
`docker` group (see Security below), and finally writes
`/var/lib/sandbox-provisioned`. It does **not** clone private repos or start
local dev stacks; the agent does that per session via `sandbox_exec`.

All output is teed to `/var/log/sandbox-provision.log`, which
`sandbox_wait_ready` tails live until the marker appears. VMs are created **without** a service
account, so nothing running in the sandbox can call GCP APIs.

`scripts/setup-sandbox-vm.sh` is a **manual** image-bake helper (optional repo
clones, hardhat/ganache, cron cleanup). It is **not** run automatically on boot.

## Safety Features

### Command Validation

The sandbox blocks dangerous commands:

```typescript
// Always blocked
- rm -rf /
- dd if=/dev/...
- mkfs
- sudo
- Fork bombs
```

These regexes catch accidents, not adversaries — the real boundary is the
disposable VM itself (unprivileged user, no sudo, no GCP identity). The Phase 2
GitHub token (`SANDBOX_GITHUB_TOKEN`) stays on the Moon server only — it is
never written to the sandbox VM or passed over SSH. Model-supplied `env` values
are single-quoted, `cwd` must be inside the workspace, and `PATH`/`LD_PRELOAD`-style
variables cannot be overridden.

**Docker group ≈ root:** the startup script adds the SSH user to the `docker`
group so `sandbox_exec` can run `docker` / `docker compose`. On Linux, access
to the Docker socket is effectively host-root — treat it as a known MVP trade-off
inside an isolated throwaway VM, not as a fine-grained sandbox boundary.

### Session confinement

Every session is confined to its workspace, `/workspace/sessions/{sessionId}`.
`sandbox_read`/`sandbox_write`/`sandbox_list` reject any path outside it
(after `..` normalisation), `sandbox_exec` runs there by default and an
explicit `cwd` must be inside it, and the tool descriptions tell the model
that nothing outside the workspace belongs to the session. Shell commands
themselves are not path-restricted (a shell can't be), so this is a session
boundary, not a security boundary — the VM and unprivileged user are that.

### Resource Limits

- **VM-level:** e2-medium has 2 vCPU, 4 GB RAM (hard limit)
- **Disk:** 30 GB total, ~10 GB per session
- **Timeout:** 30 s default per command (auto-raised for installs/builds), capped by `SANDBOX_COMMAND_TIMEOUT_MS`
- **Output:** stdout/stderr are truncated at 200 KB each (`truncated: true` in the result)
- **Auto-stop:** VMs auto-stop after 1 hour of inactivity

### Session Isolation

Each user gets their own session with:

- Isolated workspace directory
- Separate SSH executor
- Independent activity tracking

### Audit Logging

All commands are logged with:

- User ID
- Session ID
- Command (sanitized)
- Timestamp
- Exit code

## Cost Management

### Spot Instances

The sandbox uses **spot instances** which are ~70% cheaper than on-demand:

| Instance Type            | On-Demand | Spot   | Savings |
| ------------------------ | --------- | ------ | ------- |
| e2-medium (2 vCPU, 4 GB) | ~$24/mo   | ~$7/mo | 70%     |

**Trade-off:** Spot instances can be preempted by GCP. Moon handles this gracefully by recreating the VM.

### Auto-Stop

VMs automatically stop after 1 hour of inactivity:

```typescript
// sandbox:cleanup job (hourly, SANDBOX_CLEANUP_CRON)
await sessionManager.cleanupIdleSessions(); // stop VMs idle > SANDBOX_IDLE_TIMEOUT_MS
await sessionManager.cleanupExpiredSessions(); // delete sessions > SANDBOX_MAX_SESSION_DURATION_MS (and failed/stuck ones)
await sessionManager.cleanupOrphanVMs(); // delete sandbox-labelled VMs with no session record
```

A stopped VM is restarted transparently on the user's next sandbox call (its
external IP may change; Moon refreshes it).

### Session Limits

- One active session (one VM) per user; parallel calls reuse it
- Sessions expire after 24 hours
- Expired sessions are automatically deleted

### Monthly Cost Estimate

| Component      | Cost           |
| -------------- | -------------- |
| VM (spot)      | ~$7/mo         |
| Disk (30 GB)   | ~$2/mo         |
| Network egress | ~$0-5/mo       |
| GCP API calls  | ~$0.01/mo      |
| **Total**      | **~$10-15/mo** |

## Troubleshooting

### VM Won't Start

**Symptom:** `Failed to create VM: ...`

**Solutions:**

1. Check service account has Compute Admin role
2. Verify `GCP_PROJECT_ID` is correct
3. Check GCP billing is enabled
4. Verify zone has e2-medium capacity

### SSH Connection Failed

**Symptom:** `SSH connection failed: ...`

**Solutions:**

1. Check firewall allows SSH (port 22) to the VM's network
2. Verify `SANDBOX_SSH_PRIVATE_KEY` decodes to a valid key (`base64 -d | ssh-keygen -y -f /dev/stdin`)
3. Check the VM's `ssh-keys` metadata contains `SANDBOX_SSH_USERNAME:` and OS Login is not enforced on the project
4. Check VM is in RUNNING state

### Command Timeout

**Symptom:** `Command timed out after 300000ms`

**Solutions:**

1. Increase the timeout parameter (up to `SANDBOX_COMMAND_TIMEOUT_MS`): `sandbox_exec("long-command", { timeout: 300 })`
2. Run command in background: `sandbox_exec("nohup long-command &")`
3. Break command into smaller steps

### Permission Denied

**Symptom:** `Permission denied (publickey)`

**Solutions:**

1. Regenerate SSH key pair and update `SANDBOX_SSH_PRIVATE_KEY` in `.env.local`
2. Delete the user's current session so a VM is created with the new key
3. Verify `SANDBOX_SSH_USERNAME` was not changed after the VM was created (the user is created from metadata at first boot)

## Advanced Configuration

### Custom VM Image

Create a custom image with pre-installed dependencies:

```bash
# Create disk from existing VM
gcloud compute images create moon-sandbox-base \
  --source-disk=sandbox-base-vm \
  --source-disk-zone=us-central1-a \
  --family=moon-sandbox

# Update env var
GCP_VM_IMAGE_FAMILY=moon-sandbox
```

### Larger VM

For heavy workloads, use a larger machine type:

```bash
GCP_VM_MACHINE_TYPE=e2-standard-4  # 4 vCPU, 16 GB RAM
```

**Cost:** ~$95/mo on-demand, ~$29/mo spot

### Multiple VMs

For multi-user isolation, create separate VMs per user:

```typescript
// Session manager already handles this: one VM per user
const session = await sessionManager.getOrCreateSession(userId);
// VM name: sandbox-session-{timestamp}-{random}, labelled user=<userId>
```

### Persistent Storage

Attach a persistent disk for data that survives VM restarts:

```bash
# Create disk
gcloud compute disks create sandbox-data \
  --size=100GB \
  --zone=us-central1-a

# Attach to VM
gcloud compute instances attach-disk sandbox-xxx \
  --disk=sandbox-data \
  --zone=us-central1-a
```

## Security Best Practices

1. **Restrict SSH access** — Firewall tag `moon-sandbox` + source ranges limited
   to Moon egress / known admin CIDRs (see Step 5). Avoid `0.0.0.0/0`.
2. **Use service account with minimal permissions** — Don't use your personal account
3. **Rotate SSH keys** — Regenerate keys periodically
4. **Monitor usage** — Check GCP billing dashboard regularly
5. **Understand Docker privilege** — `docker` group membership is root-equivalent on the VM
6. **Follow-up: IAP-only SSH** — Remove public IPs and use IAP TCP forwarding (not wired in Phase 1)
7. **Enable VPC Service Controls** — Prevent data exfiltration (org-level)

## Monitoring

### View Active Sessions

```typescript
const sessions = await sessionManager.listUserSessions(userId);
console.log(sessions);
```

### Check VM Status

```typescript
const vm = await vmManager.getVM(vmName);
console.log(vm.status); // RUNNING, STOPPED, TERMINATED
```

### View Cleanup Logs

```bash
# In GCP Logs Explorer
resource.type="gce_instance"
resource.labels.instance_id="sandbox-*"
```

Moon-side cleanup runs in the worker (`[sandbox-cleanup]` log prefix); the job
result on the `moon` queue lists what was stopped/deleted.

## Trust ladder (L0–L3)

Moon teammate autonomy is encoded in `src/lib/sandbox/config.ts`:

| Level  | Meaning (today)                                                                              |
| ------ | -------------------------------------------------------------------------------------------- |
| **L0** | Observe / answer only — **no sandbox tools** (`sandbox_exec`, read/write, destroy, fix-loop) |
| **L1** | Sandbox VM tools + optional fix loop (draft PR on `owner/name`; never merge; token on host)  |
| **L2** | _(planned)_ Human-approved or non-draft PR — **not implemented**; effective trust stays L1   |
| **L3** | _(planned)_ Higher autonomy — **not implemented**; effective trust stays L1                  |

**Resolution:** If `MOON_TRUST_LEVEL` is unset, trust is derived: **L1** when sandbox VM env is set, **L0** otherwise. Fix-loop tools additionally require `SANDBOX_FIX_LOOP_ENABLED` + `SANDBOX_GITHUB_TOKEN`.

**Override safety:** Invalid `MOON_TRUST_LEVEL` (typo, empty, out of range) fails closed to **L0** — never falls back to derivation. Explicit `MOON_TRUST_LEVEL=L0` removes all sandbox tools even when VM env is set.

**Monotonic ceiling:** `getEffectiveTrustLevel()` caps at `MAX_IMPLEMENTED_TRUST_LEVEL` (**L1**). Configured L2/L3 → effective L1 (sandbox + fix-loop when env on); L2/L3-only features are not implemented yet.

## Phase 2 fix loop

When L1 trust is satisfied (`SANDBOX_FIX_LOOP_ENABLED=true`, `SANDBOX_GITHUB_TOKEN`, sandbox VM env, and trust ≥ L1), Moon adds `sandbox_seed_repo` / `sandbox_draft_pr` and loads the `sandbox-fix-loop` skill on matching requests. The model:

1. Gathers context (memory incident index, linked chat)
2. Calls `sandbox_seed_repo` to materialize `owner/name` on the VM (host bundle → SFTP → `git clone` on VM; no VM GitHub auth)
3. Reproduces in the VM, patches, runs tests
4. Calls `sandbox_draft_pr` to bundle commits from the VM, pull the bundle over
   SFTP, push the branch from the Moon server, and open a **draft** PR on
   `owner/name` (allowlisted; never merge)

**Token-off-VM:** `SANDBOX_GITHUB_TOKEN` is used only on the Moon host (seed clone,
draft-PR clone/push, GitHub API via `GH_TOKEN` + git credential helper — never
embedded in remote URLs). The sandbox VM runs `git clone` from host-pushed bundles
and `git bundle create` on a clean checkout using `origin/<base>..HEAD`; the
remote-tracking ref must come from `sandbox_seed_repo` — **no `git fetch` or
`git clone` of private GitHub URLs on the VM**. Seed bundles over **128 MiB** and
draft-PR bundles over **32 MiB** are rejected before SFTP transfer.

On success with an `entity_id`, `upsertIncidentBundle` stores
`sandbox_fix_pr_url` and `sandbox_session_id` on the incident bundle
`metadata`. Telemetry: `sandbox_draft_pr_opened`, `sandbox_fix_loop_completed`.

**Notifications:** opening a draft PR sends a `sandbox.draft_pr` notification
through the notifier (`configureNotifier()` or `NOTIFY_WEBHOOK_URL`).

**CI results (optional):** configure a GitHub webhook on `owner/name` pointing at
`https://<moon-host>/api/webhooks/github`. Set the webhook **Secret** to the same
value as Moon's `GITHUB_WEBHOOK_SECRET` and subscribe to **check suite** events.
When CI completes on a draft fix-loop PR Moon opened, Moon records the result on
the incident and sends a `sandbox.draft_pr_ci` notification.

Dogfood in web chat (sandbox-configured dev/staging): ask Moon to fix a small
bug in `owner/name` with repro steps; confirm a draft PR opens and metadata
writeback when an entity id is in the conversation.

## Future Enhancements

Potential improvements:

- [x] Streaming output for long-running commands
- [ ] Resource monitoring and alerts
- [ ] Custom GCP images per use case
- [ ] Approval gates for destructive operations
- [ ] Multi-region support
- [ ] Auto-scaling based on demand
- [ ] Cost optimization with committed use discounts

## Support

For issues or questions:

1. Check the troubleshooting section above
2. Review GCP VM logs in Cloud Logging
3. Check Moon logs for sandbox-related errors

---

**Last Updated:** 2026-09-10  
**Version:** 1.2.0 (Trust ladder L0–L3 — L1 ceiling for fix loop)
