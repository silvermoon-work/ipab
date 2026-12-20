import { defineWebAppMethod, runWebApp } from "@ipab/web-app-sdk";
import {
  parseGreetingReply,
  parseGreetingRequest,
} from "../shared/protocol.js";

const IPAB_WEB_CHANNEL_NAME = "ipab.web/v1";

function parseCanonicalLoopbackPort(url: string): number {
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(url);
  if (!match) {
    throw new Error(`Unexpected Web App listener URL: ${url}`);
  }
  const port = Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid Web App listener port in URL: ${url}`);
  }
  return port;
}

async function main(): Promise<void> {
  const ipab = globalThis.ipab;
  if (!ipab) {
    throw new Error(
      "IPAB application context is required to start this Web App.",
    );
  }

  const serverController = new AbortController();
  const announcementController = new AbortController();
  const state: {
    announcementPromise: Promise<void> | undefined;
    announcementFailure: { readonly error: unknown } | undefined;
    serverSettled: boolean;
  } = {
    announcementPromise: undefined,
    announcementFailure: undefined,
    serverSettled: false,
  };

  const failAnnouncement = (error: unknown): void => {
    if (state.serverSettled) return;
    state.announcementFailure ??= { error };
    if (!serverController.signal.aborted) {
      serverController.abort(error);
    }
  };

  // Graceful shutdown negotiation (HTTP request draining and server close) is wired
  // automatically by runWebApp. Pass an optional `onShutdownRequest` handler below
  // to customize shutdown decisions or run extra cleanup before exiting.
  const serverPromise = runWebApp({
    frontendRoot: "resources/web",
    openBrowser: false,
    signal: serverController.signal,
    onListening(url) {
      const port = parseCanonicalLoopbackPort(url);
      state.announcementPromise = (async () => {
        let channel: Awaited<ReturnType<typeof ipab.openChannel>> | undefined;
        try {
          channel = await ipab.openChannel(IPAB_WEB_CHANNEL_NAME, {
            metadata: { port },
            signal: announcementController.signal,
          });
        } catch (error) {
          failAnnouncement(error);
          throw error;
        } finally {
          if (channel && !channel.closed) {
            await channel.close("web_ready_acknowledged").catch(() => {});
          }
        }
      })();
      state.announcementPromise.catch(() => {});
    },
    // onShutdownRequest: (request) => { ... },
    handlers: {
      greet: defineWebAppMethod({
        request: { parse: parseGreetingRequest },
        response: { parse: parseGreetingReply },
        handle(input, context) {
          context.signal.throwIfAborted();
          context.emit("greeting", { name: input.name });
          return { message: `Hello, ${input.name}. Your App is listening.` };
        },
      }),
    },
  });

  let serverFailure: { readonly error: unknown } | undefined;
  try {
    await serverPromise;
  } catch (error) {
    serverFailure = { error };
  } finally {
    state.serverSettled = true;
    if (!announcementController.signal.aborted) {
      announcementController.abort();
    }
    if (state.announcementPromise) {
      await state.announcementPromise.catch(() => {});
    }
  }

  if (state.announcementFailure) {
    throw state.announcementFailure.error;
  }
  if (serverFailure) {
    throw serverFailure.error;
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
