import { defineWebAppMethod, runWebApp } from "@ipab/web-app-sdk";
import {
  parseGreetingReply,
  parseGreetingRequest,
} from "../shared/protocol.js";

// Graceful shutdown negotiation (HTTP request draining and server close) is wired
// automatically by runWebApp. Pass an optional `onShutdownRequest` handler below
// to customize shutdown decisions or run extra cleanup before exiting.
void runWebApp({
  frontendRoot: "resources/web",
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
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
