/**
 * Sandbox VM execution for Moon - allows AI to execute commands on a remote VM.
 */

export { createSessionManager, type SandboxSession } from "./session-manager";
export { createSSHExecutor, SSHExecutor } from "./ssh-executor";
export {
  createVmProvider,
  registerVmProvider,
  type CreateVmOptions,
  type SandboxVm,
  type SandboxVmState,
  type VmProvider,
  type VmProviderDefinition,
} from "./vm-provider";
export { validateCommand, validatePath } from "./safety";
export { getSandboxTools } from "./tools";
export {
  isSandboxConfigured,
  isSandboxFixLoopEnabled,
  isSandboxTrustAllowed,
  TRUST_LEVEL,
  trustLevelLabel,
  getConfiguredTrustLevel,
  getEffectiveTrustLevel,
  deriveTrustLevelFromFlags,
  isFixLoopTrustAllowed,
  MAX_IMPLEMENTED_TRUST_LEVEL,
} from "./config";
