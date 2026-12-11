import {
  connectMcpAppView,
  type McpAppHostContext,
} from "@ipab/mcp-apps-sdk/view";
import { statusResultSchema } from "../shared/protocol.js";

const form = document.querySelector<HTMLFormElement>("#greet-form");
const input = document.querySelector<HTMLInputElement>("#name-input");
const button = document.querySelector<HTMLButtonElement>("#submit-btn");
const reply = document.querySelector<HTMLElement>("#reply");
const counter = document.querySelector<HTMLElement>("#counter");

function applyTheme(context: McpAppHostContext): void {
  if (context.theme === "dark" || context.theme === "light") {
    document.documentElement.dataset["theme"] = context.theme;
  }
}

function renderState(structured: unknown): void {
  const parsed = statusResultSchema.safeParse(structured);
  if (!parsed.success || !reply || !counter) return;
  reply.textContent = parsed.data.greeting;
  counter.textContent = `Greetings sent: ${String(parsed.data.count)}`;
}

void (async () => {
  if (!form || !input || !button || !reply || !counter) return;
  const view = await connectMcpAppView({
    appInfo: { name: "mcp-app-view", version: "0.1.0" },
    onHostContextChanged(context) {
      applyTheme(context);
    },
    onToolResult(params) {
      renderState(params["structuredContent"]);
    },
  });

  applyTheme(view.hostContext);
  button.disabled = false;

  const initial = await view.callTool("get_status", {});
  renderState(initial.structuredContent);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    button.disabled = true;
    void view
      .callTool("greet", { name })
      .then((result) => {
        renderState(result.structuredContent);
        if (result.structuredContent) {
          void view
            .scheduleModelContext({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result.structuredContent),
                },
              ],
              structuredContent: result.structuredContent,
            })
            .catch(() => {});
        }
        input.value = "";
      })
      .catch((error: unknown) => {
        reply.textContent =
          error instanceof Error ? error.message : "Greeting failed.";
      })
      .finally(() => {
        button.disabled = false;
      });
  });

  window.addEventListener(
    "pagehide",
    () => {
      view.close();
    },
    { once: true },
  );
})().catch((error: unknown) => {
  if (reply) {
    reply.textContent =
      error instanceof Error ? error.message : "Could not connect to MCP host.";
  }
});
