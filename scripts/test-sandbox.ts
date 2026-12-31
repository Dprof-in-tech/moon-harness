#!/usr/bin/env tsx
/**
 * Test script to verify sandbox VM setup and execution
 */

import fs from "fs";
import path from "path";

// Load environment variables from .env file manually
const envPath = path.join(__dirname, "..", ".env");
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, "utf-8");
  envContent.split("\n").forEach((line) => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) {
      const [key, ...valueParts] = trimmed.split("=");
      if (key && valueParts.length > 0) {
        // Strip trailing inline comments ("VALUE  # note")
        const value = valueParts
          .join("=")
          .replace(/\s+#.*$/, "")
          .trim();
        process.env[key.trim()] ??= value;
      }
    }
  });
}

import { createSessionManager } from "../src/lib/sandbox/session-manager";
import { createVmProvider } from "../src/lib/sandbox/vm-provider";
import { getRedis } from "../src/lib/jobs/redis";

/** Close pooled SSH + Redis handles so the process can exit on its own. */
async function shutdown(code: number): Promise<never> {
  try {
    createSessionManager().closeAll();
    await getRedis().quit();
  } catch {
    // best effort
  }
  process.exit(code);
}

async function testSandbox() {
  console.log("🧪 Testing Sandbox VM Setup...\n");

  // Check environment variables
  console.log("1️⃣  Checking environment variables...");
  const requiredVars = [
    "GCP_PROJECT_ID",
    "GCP_SERVICE_ACCOUNT_KEY",
    "SANDBOX_SSH_PRIVATE_KEY",
  ];

  const missingVars = requiredVars.filter((v) => !process.env[v]);
  if (missingVars.length > 0) {
    console.error(
      `❌ Missing environment variables: ${missingVars.join(", ")}`,
    );
    console.error("Please check your .env.local file");
    await shutdown(1);
  }
  console.log("✅ All required environment variables are set\n");

  // Test VM Manager
  console.log("2️⃣  Testing VM Manager...");
  try {
    const vmManager = createVmProvider();
    console.log("✅ VM Manager initialized successfully\n");

    // List existing VMs
    console.log("3️⃣  Listing existing sandbox VMs...");
    const vms = await vmManager.listSandboxVMs();
    console.log(`Found ${vms.length} sandbox VM(s):`);
    vms.forEach((vm) => {
      console.log(`  - ${vm.name} (${vm.state})`);
    });
    console.log("");
  } catch (error) {
    console.error("❌ VM Manager test failed:", error);
    await shutdown(1);
  }

  // Test Session Manager
  console.log("4️⃣  Testing Session Manager...");
  // Tracked outside the try so a failure mid-test still tears the VM down.
  let createdSessionId: string | null = null;
  const sessionManager = createSessionManager();
  try {
    console.log("✅ Session Manager initialized successfully\n");

    // Create a test session
    console.log("5️⃣  Creating test session...");
    const session = await sessionManager.createSession({
      userId: "test-user",
      useSpot: true,
    });
    createdSessionId = session.id;
    console.log("✅ Session created:");
    console.log(`  - Session ID: ${session.id}`);
    console.log(`  - VM Name: ${session.vmName}`);
    console.log(`  - VM Host: ${session.vmHost}`);
    console.log(`  - Status: ${session.status}`);
    console.log(`  - Workspace: ${session.workspacePath}\n`);

    // Test command execution
    console.log("6️⃣  Testing command execution...");
    const executor = await sessionManager.getExecutor(session.id);

    // Simple test command
    console.log('Running: echo "Hello from sandbox VM!"');
    const result1 = await executor.exec('echo "Hello from sandbox VM!"');
    console.log("✅ Command executed:");
    console.log(`  - Exit code: ${result1.exitCode}`);
    console.log(`  - Output: ${result1.stdout.trim()}\n`);

    // Test file operations
    console.log("7️⃣  Testing file operations...");

    // Write a file
    const testContent = "This is a test file from Moon sandbox";
    await executor.writeFile("test.txt", testContent);
    console.log("✅ File written: test.txt");

    // Read the file
    const readContent = await executor.readFile("test.txt");
    console.log("✅ File read successfully");
    console.log(`  - Content: ${readContent}\n`);

    // List files
    console.log("8️⃣  Listing workspace files...");
    const files = await executor.listFiles(".");
    console.log("✅ Files in workspace:");
    files.forEach(
      (file: { name: string; isDirectory: boolean; size: number }) => {
        console.log(
          `  - ${file.name} (${file.isDirectory ? "dir" : "file"}, ${file.size} bytes)`,
        );
      },
    );
    console.log("");

    // Wait for the startup script to finish installing tooling, then verify it.
    console.log("9️⃣  Waiting for VM provisioning (Docker/Node/Go/Python)...");
    const provisionStart = Date.now();
    let atLineStart = true;
    await executor.waitForProvisioned({
      stream: (text) => {
        // Indent the streamed provisioning log under this step
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const last = i === lines.length - 1;
          if (atLineStart && (line || !last)) process.stdout.write("   │ ");
          process.stdout.write(line + (last ? "" : "\n"));
          atLineStart = !last || line === "";
        }
      },
    });
    if (!atLineStart) process.stdout.write("\n");
    console.log(
      `✅ Provisioned in ${Math.round((Date.now() - provisionStart) / 1000)}s\n`,
    );

    console.log("🔟  Verifying installed tooling...");
    const MIN_NODE_MAJOR = 20;
    const MIN_GO_MINOR = 22; // go1.22+
    const toolChecks: Array<{
      name: string;
      command: string;
      verify?: (out: string) => string | null;
    }> = [
      { name: "Docker", command: "docker --version" },
      { name: "Docker daemon (as sandbox user)", command: "docker ps" },
      {
        name: "Docker Compose plugin",
        command: "docker compose version",
        verify: (out) => {
          // Plugin releases are v2+ (v1 was the python docker-compose, which has no `docker compose`).
          const major = Number(/\bv(\d+)\./.exec(out)?.[1]);
          return major >= 2 ? null : `expected Compose plugin v2+, got: ${out}`;
        },
      },
      { name: "docker-compose shim", command: "docker-compose version" },
      {
        name: "Node.js",
        command: "node --version",
        verify: (out) => {
          const major = Number(/^v(\d+)/.exec(out)?.[1]);
          return major >= MIN_NODE_MAJOR
            ? null
            : `expected Node >= ${MIN_NODE_MAJOR}, got ${out}`;
        },
      },
      { name: "npm", command: "npm --version" },
      {
        name: "Go",
        command: "go version",
        verify: (out) => {
          const minor = Number(/go1\.(\d+)/.exec(out)?.[1]);
          return minor >= MIN_GO_MINOR
            ? null
            : `expected Go >= 1.${MIN_GO_MINOR}, got ${out}`;
        },
      },
      { name: "Python", command: "python3 --version" },
      { name: "git", command: "git --version" },
    ];

    const failures: string[] = [];
    for (const check of toolChecks) {
      const result = await executor.exec(check.command, { timeout: 15_000 });
      const firstLine = (result.stdout || result.stderr).trim().split("\n")[0];
      const problem =
        result.exitCode !== 0
          ? `exit ${result.exitCode} ${(result.stderr || result.stdout).trim().split("\n")[0]}`
          : (check.verify?.(firstLine) ?? null);
      if (!problem) {
        console.log(`  ✅ ${check.name}: ${firstLine}`);
      } else {
        failures.push(check.name);
        console.log(`  ❌ ${check.name}: ${problem}`);
      }
    }
    if (failures.length) {
      throw new Error(`Tooling checks failed: ${failures.join(", ")}`);
    }
    console.log("");

    // Run a container to prove Docker actually works end-to-end
    console.log("1️⃣1️⃣  Running a test container...");
    const hello = await executor.exec("docker run --rm hello-world", {
      timeout: 120_000,
    });
    if (hello.exitCode !== 0) {
      throw new Error(
        `docker run failed (exit ${hello.exitCode}): ${hello.stderr.trim()}`,
      );
    }
    console.log("✅ Container ran successfully\n");

    // Cleanup
    console.log("1️⃣2️⃣  Cleaning up test session...");
    await sessionManager.deleteSession(session.id);
    createdSessionId = null;
    console.log("✅ Test session deleted\n");

    console.log("🎉 All tests passed! Sandbox is ready to use.\n");
    console.log("You can now use the sandbox tools in Moon:");
    console.log("  - sandbox_exec: Execute commands");
    console.log("  - sandbox_read: Read files");
    console.log("  - sandbox_write: Write files");
    console.log("  - sandbox_list: List files");
    console.log("  - sandbox_status: Check VM status\n");
  } catch (error) {
    console.error("❌ Session Manager test failed:", error);
    if (createdSessionId) {
      console.log(
        `🧹 Deleting test session ${createdSessionId} after failure...`,
      );
      try {
        await sessionManager.deleteSession(createdSessionId);
        console.log("✅ Test session deleted");
      } catch (cleanupError) {
        console.error(
          "⚠️  Failed to delete test session; delete the VM manually:",
          cleanupError,
        );
      }
    }
    await shutdown(1);
  }

  await shutdown(0);
}

// Run the test
testSandbox().catch(async (error) => {
  console.error("❌ Unexpected error:", error);
  await shutdown(1);
});
