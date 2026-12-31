import { describe, expect, it, vi } from "vitest";
import {
  SSHExecutor,
  withSftpDeadline,
  wrapRemoteCommandWithTimeout,
} from "./ssh-executor";

describe("wrapRemoteCommandWithTimeout", () => {
  it("wraps commands with GNU timeout --foreground", () => {
    const wrapped = wrapRemoteCommandWithTimeout("echo hi", 30_000);
    expect(wrapped).toBe("timeout --foreground 30s sh -c 'echo hi'");
  });

  it("rounds up sub-second timeouts to at least 1 second", () => {
    expect(wrapRemoteCommandWithTimeout("true", 500)).toBe(
      "timeout --foreground 1s sh -c 'true'",
    );
  });

  it("returns the command unchanged when timeout is disabled", () => {
    expect(wrapRemoteCommandWithTimeout("echo hi", 0)).toBe("echo hi");
  });
});

describe("withSftpDeadline", () => {
  it("rejects when the SFTP operation exceeds the deadline", async () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      const pending = withSftpDeadline(
        () => new Promise<string>(() => {}),
        1_000,
        "write",
        onTimeout,
      );
      const rejection = expect(pending).rejects.toThrow(
        /SFTP write timed out after 1000ms/,
      );
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;
      expect(onTimeout).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns when the SFTP operation completes in time", async () => {
    await expect(
      withSftpDeadline(async () => "ok", 1_000, "read"),
    ).resolves.toBe("ok");
  });
});

describe("workspacePathFor path resolution", () => {
  const workspace = "/workspace/sessions/s1";
  const target = `${workspace}/evil`;

  function makeExecutor() {
    return new SSHExecutor({
      host: "127.0.0.1",
      port: 22,
      username: "moon",
      privateKey: "x",
      workspacePath: workspace,
    });
  }

  it("re-resolves per-file readlink on every guard (no sticky cache)", async () => {
    const executor = makeExecutor();
    vi.spyOn(executor, "connect").mockResolvedValue(undefined);
    let evilReadlinkCalls = 0;

    vi.spyOn(executor, "exec").mockImplementation(async (cmd: string) => {
      if (cmd.includes(`readlink -f '${target}'`)) {
        evilReadlinkCalls++;
        const resolved =
          evilReadlinkCalls === 1 ? `${target}\n` : "/etc/passwd\n";
        return { exitCode: 0, stdout: resolved, stderr: "" };
      }
      if (cmd.includes(`readlink -f '${workspace}'`)) {
        return { exitCode: 0, stdout: `${workspace}\n`, stderr: "" };
      }
      if (cmd.startsWith("test -e")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    });

    await expect(executor.fileExists("evil")).resolves.toBe(true);
    await expect(executor.fileExists("evil")).rejects.toThrow(
      /outside workspace/,
    );
    expect(evilReadlinkCalls).toBe(2);
  });
});
