import { runViewer } from "@ipab/open-sdk/viewer";
import { templateViewer } from "./app.js";

void runViewer({
  viewer: templateViewer,
}).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
