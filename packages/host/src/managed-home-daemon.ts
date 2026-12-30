import { L1Host } from "./l1-host.js";

async function daemon(): Promise<void> {
  const [stateDir, runId] = process.argv.slice(2);
  if (!stateDir || !runId || !process.connected)
    throw new Error("Managed Host start authorization is absent.");
  const accepted = await new Promise<boolean>((resolve) => {
    process.once("disconnect", () => {
      resolve(false);
    });
    process.once("message", (value: unknown) => {
      resolve(value === "start");
    });
  });
  if (!accepted) return;
  const controller = new AbortController();
  const host = new L1Host({
    stateDir,
    managedStart: {
      runId,
      afterLock: () => Promise.resolve(),
      beforeKernel: () => Promise.resolve(),
      beforeShutdown: () => Promise.resolve(),
    },
  });
  const shutdown = () => {
    controller.abort();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  try {
    await host.start(controller.signal);
    const interrupted = new Promise<void>((resolve) => {
      if (controller.signal.aborted) resolve();
      else
        controller.signal.addEventListener(
          "abort",
          () => {
            resolve();
          },
          {
            once: true,
          },
        );
    });
    await Promise.race([host.waitForStop(), interrupted]);
  } finally {
    await host.stop();
  }
}

void daemon().catch((error: unknown) => {
  process.emitWarning(`Managed Host startup failed: ${String(error)}`);
  process.exitCode = 1;
});
