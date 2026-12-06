import { describe, expect, it } from "vitest";
import { defineWebAppMethod, runWebApp } from "../src/index.js";

describe("explicit graceful lifecycle", { tags: ["release-e2e"] }, () => {
  it("delivers an accepted terminal method reply before releasing its caller", async () => {
    const graceful = new AbortController();
    const force = new AbortController();
    let listening!: (url: string) => void;
    const ready = new Promise<string>((resolve) => {
      listening = resolve;
    });
    const task = runWebApp({
      context: {
        appCid: "app",
        readFile: () => Promise.reject(new Error("No files")),
      },
      frontendRoot: "web",
      openBrowser: false,
      closeOnLastDisconnect: false,
      signal: force.signal,
      gracefulSignal: graceful.signal,
      onListening: listening,
      onDiagnostic: () => {},
      handlers: {
        finish: defineWebAppMethod({
          request: { parse: () => null },
          response: {
            parse: (value: unknown) => {
              if (typeof value !== "string") throw new Error("Expected string");
              return value;
            },
          },
          handle: () => {
            graceful.abort();
            return "saved";
          },
        }),
      },
    });
    try {
      const url = await ready;
      const html = await (await fetch(url)).text();
      const secret = /X-IPAB-Web":"([a-f0-9]+)"/.exec(html)![1]!;
      const headers = {
        Origin: new URL(url).origin,
        "Content-Type": "application/json",
        "X-IPAB-Web": secret,
      };
      const session = (await (
        await fetch(`${url}session`, { method: "POST", headers, body: "{}" })
      ).json()) as { session: string };
      expect(typeof session.session).toBe("string");
      const reply = await fetch(`${url}call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...session,
          id: "finish",
          method: "finish",
          input: null,
        }),
      });
      expect(await reply.json()).toMatchObject({
        type: "result",
        value: "saved",
      });
      await task;
      await expect(fetch(url)).rejects.toThrow();
    } finally {
      force.abort();
      await task.catch(() => {});
    }
  });
  it("honors a pre-aborted graceful signal without treating it as cancellation", async () => {
    await runWebApp({
      context: {
        appCid: "app",
        readFile: () => Promise.reject(new Error("No files")),
      },
      frontendRoot: "web",
      handlers: {},
      openBrowser: false,
      gracefulSignal: AbortSignal.abort(),
      onDiagnostic: () => {},
    });
  });
});
