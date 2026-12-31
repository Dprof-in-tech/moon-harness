type AsyncShutdownTask = () => Promise<void> | void;

const shutdownTasks = new Map<string, AsyncShutdownTask>();
let handlersRegistered = false;
let shutdownStarted = false;

async function runShutdown(signal: NodeJS.Signals) {
  if (shutdownStarted) {
    return;
  }

  shutdownStarted = true;
  console.log(
    `[Shutdown] Received ${signal}. Running ${shutdownTasks.size} cleanup task(s).`,
  );

  for (const [name, task] of shutdownTasks.entries()) {
    try {
      await task();
      console.log(`[Shutdown] Completed cleanup task: ${name}`);
    } catch (error) {
      console.error(`[Shutdown] Cleanup task failed: ${name}`, error);
    }
  }
}

function registerSignalHandlers() {
  if (handlersRegistered) {
    return;
  }

  handlersRegistered = true;
  process.once("SIGTERM", () => {
    void runShutdown("SIGTERM");
  });
  process.once("SIGINT", () => {
    void runShutdown("SIGINT");
  });
}

export function registerShutdownTask(name: string, task: AsyncShutdownTask) {
  shutdownTasks.set(name, task);
  registerSignalHandlers();
}
