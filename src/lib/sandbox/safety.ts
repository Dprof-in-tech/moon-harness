/**
 * Sandbox safety module - command validation, path restriction, safety rails.
 *
 * The regex blocklists below are a first line of defence against obvious
 * mistakes (accidental `rm -rf /`, `sudo`, curl-pipe-shell). They are NOT a
 * security boundary and can be bypassed by an adversarial command; the real
 * isolation is the throwaway VM (unprivileged `moon` user, no sudo, docker
 * group ≈ root on the host). GitHub tokens for the Phase 2 fix loop stay on
 * the Moon server — never on the sandbox VM. Do not lean on these patterns
 * for anything stronger.
 *
 * Trust boundary: model-facing `sandbox_exec` always runs `validateCommand`
 * with default options. Code-authored VM commands (seed materialize/cleanup)
 * pass `{ internal: true }` to skip the model denylist — never expose that
 * flag to tool input.
 */

import { realpathSync } from "fs";
import path from "path";

/**
 * Commands that are always blocked regardless of configuration.
 * These are system-level destructive operations.
 */
const ALWAYS_BLOCKED_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+\/\s*$/, // rm -rf /
  /\bdd\b.*\bof=\/dev\/[sh]d/, // dd to disk devices
  /\bmkfs\b/, // format filesystem
  /\bformat\b.*\b[cC]:\b/, // Windows format
  /\bsudo\b/, // privilege escalation
  /\bsu\s+root\b/, // switch to root
  /\bchmod\s+777\s+\//, // world-writable root
  /\bchown\s+root\b.*\b\//, // chown root on system dirs
  /\b:\(\)\s*\{\s*:\|\:&\s*\}\s*;:/, // fork bomb
];

/**
 * Dangerous patterns that should be blocked in production but might be allowed in dev.
 */
const DANGEROUS_PATTERNS = [
  /\brm\s+-[a-zA-Z]*r/, // recursive delete
  /\bcurl\b.*\|\s*(bash|sh|zsh)/, // pipe curl to shell
  /\bwget\b.*\|\s*(bash|sh|zsh)/, // pipe wget to shell
  /\beval\b/, // eval arbitrary code
  /\bexec\b/, // exec replacement
  /\bnc\b.*-e/, // netcat with exec
];

/**
 * Check if a command is allowed based on safety rules.
 * Returns { allowed: true } or { allowed: false, reason: string }.
 */
export function validateCommand(
  command: string,
  options: {
    /** Code-authored commands (seed materialize/cleanup) — not model input. */
    internal?: boolean;
    /** @deprecated use `internal` */
    allowDangerous?: boolean;
    customBlockedPatterns?: RegExp[];
  } = {},
): { allowed: boolean; reason?: string } {
  const {
    internal = false,
    allowDangerous = false,
    customBlockedPatterns = [],
  } = options;
  const skipDangerousDenylist = internal || allowDangerous;

  // Check always-blocked patterns
  for (const pattern of ALWAYS_BLOCKED_PATTERNS) {
    if (pattern.test(command)) {
      return {
        allowed: false,
        reason: `Command matches blocked pattern: ${pattern.source}`,
      };
    }
  }

  // Check dangerous patterns (unless internal/code-authored)
  if (!skipDangerousDenylist) {
    for (const pattern of DANGEROUS_PATTERNS) {
      if (pattern.test(command)) {
        return {
          allowed: false,
          reason: `Command matches dangerous pattern: ${pattern.source}`,
        };
      }
    }
  }

  // Check custom blocked patterns
  for (const pattern of customBlockedPatterns) {
    if (pattern.test(command)) {
      return {
        allowed: false,
        reason: `Command matches custom blocked pattern: ${pattern.source}`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Validate that a file path is inside the session workspace.
 * Sessions are confined to their workspace; this rejects traversal
 * (`..`), malformed input (null bytes, empty), symlink escapes, and
 * anything outside it.
 *
 * When both arguments are symlink-resolved, this is the production
 * confinement check (SSHExecutor and validatePathResolvingSymlinks).
 */
export function validatePath(
  filePath: string,
  workspacePath: string,
): { valid: boolean; reason?: string } {
  if (filePath.includes("\0")) {
    return { valid: false, reason: "Path contains null bytes" };
  }
  if (!filePath.trim()) {
    return { valid: false, reason: "Path is empty" };
  }

  const normalizedFile = normalizePath(filePath);
  const normalizedWorkspace = normalizePath(workspacePath);
  if (
    normalizedFile !== normalizedWorkspace &&
    !normalizedFile.startsWith(`${normalizedWorkspace}/`)
  ) {
    return {
      valid: false,
      reason: `Path ${filePath} is outside workspace ${workspacePath}`,
    };
  }

  return { valid: true };
}

/**
 * Resolve symlinks on the local filesystem (tests and host-side checks).
 * For not-yet-existing paths, resolves the parent directory and re-joins
 * the basename (GNU `readlink -f` semantics).
 */
export function resolveLocalSymlinkPath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    if (!base || !dir || dir === ".") return filePath;
    try {
      return path.join(realpathSync(dir), base);
    } catch {
      return filePath;
    }
  }
}

/**
 * Validate a path after resolving symlinks on the local filesystem.
 * Primarily for unit tests; VM paths use `readlink -f` in SSHExecutor.
 */
export function validatePathResolvingSymlinks(
  filePath: string,
  workspacePath: string,
): { valid: boolean; reason?: string } {
  if (filePath.includes("\0")) {
    return { valid: false, reason: "Path contains null bytes" };
  }
  if (!filePath.trim() || !workspacePath.trim()) {
    return { valid: false, reason: "Path is empty" };
  }

  const resolvedFile = resolveLocalSymlinkPath(filePath);
  const resolvedWorkspace = resolveLocalSymlinkPath(workspacePath);
  return validatePath(resolvedFile, resolvedWorkspace);
}

/**
 * Normalize a file path to prevent traversal attacks.
 */
function normalizePath(path: string): string {
  // Remove null bytes
  path = path.replace(/\0/g, "");

  // Split into segments and resolve . and ..
  const segments = path.split("/");
  const resolved: string[] = [];

  for (const segment of segments) {
    if (segment === "." || segment === "") {
      continue;
    } else if (segment === "..") {
      resolved.pop();
    } else {
      resolved.push(segment);
    }
  }

  // Reconstruct path
  const normalized = "/" + resolved.join("/");

  // Ensure it's absolute
  return normalized.startsWith("/") ? normalized : "/" + normalized;
}

/**
 * Quote a string for safe use as a single POSIX shell word.
 * Wraps in single quotes and escapes embedded single quotes, so no
 * expansion ($, backticks, globs) happens inside.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Environment variable names that must never be overridden per-command,
 * since they change how the shell resolves or loads code.
 */
const BLOCKED_ENV_NAMES = new Set([
  "PATH",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "IFS",
  "HOME",
  "SHELL",
]);

/**
 * Validate an environment variable name supplied by the model.
 */
export function validateEnvName(name: string): {
  valid: boolean;
  reason?: string;
} {
  if (!ENV_NAME_PATTERN.test(name)) {
    return {
      valid: false,
      reason: `Invalid environment variable name: ${name}`,
    };
  }
  if (BLOCKED_ENV_NAMES.has(name.toUpperCase())) {
    return {
      valid: false,
      reason: `Environment variable ${name} may not be overridden`,
    };
  }
  return { valid: true };
}

/**
 * Sanitize a command for logging (remove sensitive data).
 */
export function sanitizeCommandForLog(command: string): string {
  // Mask potential secrets
  return command
    .replace(/(password|secret|key|token|api_key)=['"][^'"]*['"]/gi, "$1=***")
    .replace(/(password|secret|key|token|api_key)=\S+/gi, "$1=***");
}

/**
 * Check if a command is potentially long-running and should have streaming enabled.
 */
export function isLongRunningCommand(command: string): boolean {
  const longRunningPatterns = [
    /\bdocker-compose\s+up\b/,
    /\bnpm\s+start\b/,
    /\bgo\s+run\b/,
    /\bpython\s+.*\.py\b/,
    /\bnode\s+.*\.js\b/,
    /\bwatch\b/,
    /\btail\s+-f\b/,
    /\btop\b/,
    /\bhtop\b/,
  ];

  return longRunningPatterns.some((pattern) => pattern.test(command));
}

/**
 * Estimate command timeout based on command type.
 */
export function estimateCommandTimeout(command: string): number {
  const DEFAULT_TIMEOUT = 30_000; // 30 seconds

  if (command.includes("docker-compose up")) {
    return 120_000; // 2 minutes for service startup
  }

  if (command.includes("npm install") || command.includes("go mod download")) {
    return 180_000; // 3 minutes for dependency installation
  }

  if (command.includes("docker build")) {
    return 300_000; // 5 minutes for image builds
  }

  if (isLongRunningCommand(command)) {
    return 60_000; // 1 minute for long-running commands
  }

  return DEFAULT_TIMEOUT;
}
