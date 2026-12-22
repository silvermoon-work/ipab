import { runEditor } from "@ipab/open-sdk/editor";
import { documentEditor } from "./app.js";

// Graceful shutdown negotiation (clean close and dirty Hot Exit draft preservation)
// is wired automatically by runEditor. Pass an optional `onShutdownRequest` handler
// below if your app needs custom shutdown checks or cleanup before exiting.
void runEditor({
  editor: documentEditor,
  // onShutdownRequest: (request, session) => { ... },
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
