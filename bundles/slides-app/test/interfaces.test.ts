import { createOpenSession } from "@ipab/open-sdk";
import { runWebApp } from "@ipab/web-app";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { slidesApp } from "../src/app.js";
import { slidesMcp } from "../src/mcp.js";
import { slidesWeb } from "../src/web.js";
import {
  createMemoryStorage,
  createOutlineOnlyDeck,
  createSampleFiles,
  DECK_PLAN_SENTINEL,
  SAMPLE_SVG,
  SECTION_PLAN_SENTINEL,
  SLIDE_PLAN_SENTINEL,
} from "./fixtures.js";

describe("MCP and Web interfaces", { tags: ["unit"] }, () => {
  it("exposes all MCP tools and returns clean errors on invalid edits", async () => {
    const { storage, bundleCid, checkpoints, submitted } =
      createMemoryStorage();
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });

    const server = slidesMcp(session);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        "checkpoint_deck",
        "delete_section",
        "delete_slide",
        "finish_deck",
        "list_templates",
        "read_deck",
        "reorder_sections",
        "reorder_slides",
        "update_deck_meta",
        "upsert_section",
        "upsert_slide",
      ]);

      const readRes = await client.callTool({
        name: "read_deck",
        arguments: {},
      });
      const readData = JSON.parse(
        (readRes.content as { type: string; text: string }[])[0]!.text,
      ) as {
        deck: {
          title: string;
          plan?: string;
          sections: { id: string; plan?: string; slides: { id: string }[] }[];
        };
        templates: unknown[];
      };
      expect(readData.deck.title).toBe("Quarterly Architecture Review");
      expect(readData.deck.plan).toContain(DECK_PLAN_SENTINEL);
      expect(readData.deck.sections).toHaveLength(2);
      expect(readData.templates).toHaveLength(2);

      const listRes = await client.callTool({
        name: "list_templates",
        arguments: {},
      });
      const listData = JSON.parse(
        (listRes.content as { type: string; text: string }[])[0]!.text,
      ) as { templates: { alias: string }[] };
      expect(listData.templates.map((t) => t.alias)).toEqual([
        "bullet-list",
        "title-hero",
      ]);

      const metaRes = await client.callTool({
        name: "update_deck_meta",
        arguments: { title: "MCP Updated Deck", plan: "MCP planned arc" },
      });
      expect(metaRes.isError).toBeFalsy();

      const upsertSectionRes = await client.callTool({
        name: "upsert_section",
        arguments: {
          id: "sec-mcp",
          title: "MCP Section",
          plan: "Section created via MCP",
        },
      });
      expect(upsertSectionRes.isError).toBeFalsy();

      const reorderSectionsRes = await client.callTool({
        name: "reorder_sections",
        arguments: { ids: ["sec-intro", "sec-mcp", "sec-deep-dive"] },
      });
      expect(reorderSectionsRes.isError).toBeFalsy();

      const upsertRes = await client.callTool({
        name: "upsert_slide",
        arguments: {
          id: "mcp-slide",
          sectionId: "sec-intro",
          template: "bullet-list",
          plan: "Slide plan via MCP",
          data: { heading: "Added via MCP", items: ["Item 1"] },
        },
      });
      expect(upsertRes.isError).toBeFalsy();

      // Deleting a non-empty section without force returns clean MCP error
      const badDeleteSection = await client.callTool({
        name: "delete_section",
        arguments: { id: "sec-intro" },
      });
      expect(badDeleteSection.isError).toBe(true);

      // Deleting an empty section succeeds
      const deleteSectionRes = await client.callTool({
        name: "delete_section",
        arguments: { id: "sec-mcp" },
      });
      expect(deleteSectionRes.isError).toBeFalsy();

      // Invalid slide data returns clean MCP error
      const badUpsert = await client.callTool({
        name: "upsert_slide",
        arguments: {
          id: "bad-slide",
          sectionId: "sec-intro",
          template: "title-hero",
          data: {},
        },
      });
      expect(badUpsert.isError).toBe(true);
      expect(
        (badUpsert.content as { type: string; text: string }[])[0]!.text,
      ).toContain("error");

      const reorderRes = await client.callTool({
        name: "reorder_slides",
        arguments: {
          sectionId: "sec-intro",
          ids: ["mcp-slide", "cover", "agenda"],
        },
      });
      expect(reorderRes.isError).toBeFalsy();

      const deleteRes = await client.callTool({
        name: "delete_slide",
        arguments: { id: "agenda" },
      });
      expect(deleteRes.isError).toBeFalsy();

      const cpRes = await client.callTool({
        name: "checkpoint_deck",
        arguments: {},
      });
      expect(cpRes.isError).toBeFalsy();
      expect(checkpoints).toHaveLength(1);

      const finishRes = await client.callTool({
        name: "finish_deck",
        arguments: {},
      });
      expect(finishRes.isError).toBeFalsy();
      expect(submitted).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("serves Web RPC handlers with streaming resource URLs, getDeckRevision, exportHtml, checkpoint, and finish", async () => {
    const { storage, bundleCid, checkpoints, submitted } =
      createMemoryStorage();
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });

    const web = slidesWeb(session);
    expect(web.frontendRoot).toBe("resources/web");

    const callCtx = {
      signal: new AbortController().signal,
      emit: () => {},
    };

    const rev = (await web.handlers.getDeckRevision.invoke(null, callCtx)) as {
      revision: number;
    };
    expect(rev).toEqual({ revision: 0 });

    const state = (await web.handlers.getDeckState.invoke(null, callCtx)) as {
      title: string;
      description?: string;
      plan?: string;
      revision: number;
      sectionsHtml: string;
      slides: {
        id: string;
        sectionId: string;
        sectionTitle: string;
        html?: string;
        plan?: string;
      }[];
      sections: {
        id: string;
        title: string;
        plan?: string;
        slides: { id: string; globalIndex: number; plan?: string }[];
      }[];
      templates?: unknown;
    };
    expect(state.title).toBe("Quarterly Architecture Review");
    expect(state.description).toBe("Q4 engineering overview");
    expect(state.plan).toContain(DECK_PLAN_SENTINEL);
    expect(state.revision).toBe(0);
    expect(state.slides).toHaveLength(2);
    expect(state.slides[0]?.sectionId).toBe("sec-intro");
    expect(state.slides[0]?.sectionTitle).toBe("Introduction");
    expect(state.slides[0]?.html).toBeUndefined();
    expect(state.slides[0]?.plan).toBeUndefined();
    expect(state.sections).toHaveLength(2);
    expect(state.sections[0]?.slides.map((s) => s.globalIndex)).toEqual([0, 1]);
    expect(state.sections[1]?.slides).toEqual([]);
    expect(state.templates).toBeUndefined();
    const expectedSvgB64 = Buffer.from(SAMPLE_SVG, "utf8").toString("base64");
    expect(state.sectionsHtml).toContain(
      "/resources/bundle/assets/logo.svg?rev=0",
    );
    expect(state.sectionsHtml).not.toContain("data:image/svg+xml;base64,");
    expect(state.sectionsHtml).not.toContain(DECK_PLAN_SENTINEL);
    expect(state.sectionsHtml).not.toContain(SECTION_PLAN_SENTINEL);
    expect(state.sectionsHtml).not.toContain(SLIDE_PLAN_SENTINEL);

    // readResource streams bundle assets and rejects missing/unsafe paths
    const streamedSvg = await web.readResource("bundle/assets/logo.svg", {
      signal: callCtx.signal,
    });
    expect(streamedSvg?.contentType).toBe("image/svg+xml");
    expect(
      await web.readResource("bundle/assets/missing.png", {
        signal: callCtx.signal,
      }),
    ).toBeNull();
    expect(
      await web.readResource("bundle/../secret.txt", {
        signal: callCtx.signal,
      }),
    ).toBeNull();
    expect(
      await web.readResource("unknown/path", { signal: callCtx.signal }),
    ).toBeNull();

    // readAsset validates missing/unsafe paths
    const asset = (await web.handlers.readAsset.invoke(
      { path: "./assets/logo.svg" },
      callCtx,
    )) as { path: string; mimeType: string; base64: string; dataUri: string };
    expect(asset.path).toBe("assets/logo.svg");
    expect(asset.mimeType).toBe("image/svg+xml");
    expect(asset.base64).toBe(expectedSvgB64);

    await expect(
      web.handlers.readAsset.invoke({ path: "assets/missing.png" }, callCtx),
    ).rejects.toThrow(/not found/i);

    await expect(
      web.handlers.readAsset.invoke({ path: "../secret.txt" }, callCtx),
    ).rejects.toThrow(/Unsafe asset path/i);

    // exportHtml produces self-contained standalone HTML without authoring plan notes
    const exported = (await web.handlers.exportHtml.invoke(null, callCtx)) as {
      filename: string;
      html: string;
    };
    expect(exported.filename).toBe("quarterly-architecture-review.html");
    expect(exported.html).toContain("<!doctype html>");
    expect(exported.html).toContain(
      `data:image/svg+xml;base64,${expectedSvgB64}`,
    );
    expect(exported.html).toContain("Welcome everyone to the review.");
    expect(exported.html).not.toContain(DECK_PLAN_SENTINEL);
    expect(exported.html).not.toContain(SECTION_PLAN_SENTINEL);
    expect(exported.html).not.toContain(SLIDE_PLAN_SENTINEL);
    expect(exported.html).toContain("ipab-standalone-shell");
    expect(exported.html).toContain("ArrowRight");

    // checkpoint
    const cp = (await web.handlers.checkpoint.invoke(null, callCtx)) as {
      bundleCid: string;
      revision: number;
    };
    expect(cp.bundleCid).toBeTruthy();
    expect(checkpoints).toHaveLength(1);

    // finish
    const fin = (await web.handlers.finish.invoke(null, callCtx)) as {
      bundleCid: string;
      revision: number;
    };
    expect(fin.bundleCid).toBeTruthy();
    expect(submitted).toHaveLength(1);
  });

  it("handles non-finished status, empty slug, and render cache errors", async () => {
    const fakeSession = {
      model: {},
      bundle: { files: [] },
      revision: 0,
      invoke: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw "string-failure";
      },
      checkpoint: () => Promise.resolve({ bundleCid: "cid", revision: 0 }),
      finish: () => Promise.resolve({ status: "cancelled" as const }),
    };
    const web = slidesWeb(fakeSession as never);
    await expect(
      web.handlers.finish.invoke(null, {
        signal: new AbortController().signal,
        emit: () => {},
      }),
    ).rejects.toThrow(/cancelled/i);

    // Non-Error rejection in MCP tool
    const server = slidesMcp(fakeSession as never);
    const client = new Client({ name: "err-client", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({ name: "read_deck", arguments: {} });
      expect(res.isError).toBe(true);
      expect(
        (res.content as { type: string; text: string }[])[0]!.text,
      ).toContain("Slides tool execution failed");
    } finally {
      await client.close();
      await server.close();
    }

    // Punctuation-only title + no description + no reveal width/height
    const { storage, bundleCid } = createMemoryStorage();
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });
    await session.invoke("updateDeckMeta", {
      title: "!!!",
      description: null,
      reveal: null,
    });
    const web2 = slidesWeb(session);
    const callCtx = {
      signal: new AbortController().signal,
      emit: () => {},
    };
    const state = (await web2.handlers.getDeckState.invoke(null, callCtx)) as {
      description?: string;
    };
    expect(state.description).toBeUndefined();
    const exported = (await web2.handlers.exportHtml.invoke(null, callCtx)) as {
      filename: string;
      html: string;
    };
    expect(exported.filename).toBe("slides-deck.html");
    expect(exported.html).toContain("1280px");
    await session.close();

    // Outline-only (0-slide) deck works cleanly in getDeckState and exportHtml
    const outlineStore = createMemoryStorage(
      createSampleFiles(createOutlineOnlyDeck()),
    );
    const outlineSession = await createOpenSession({
      app: slidesApp,
      bundleCid: outlineStore.bundleCid,
      storage: outlineStore.storage,
    });
    const outlineWeb = slidesWeb(outlineSession);
    const outlineState = (await outlineWeb.handlers.getDeckState.invoke(
      null,
      callCtx,
    )) as {
      plan?: string;
      sectionsHtml: string;
      slides: unknown[];
      sections: { id: string; slides: unknown[] }[];
    };
    expect(outlineState.plan).toBe(DECK_PLAN_SENTINEL);
    expect(outlineState.sectionsHtml).toBe("");
    expect(outlineState.slides).toEqual([]);
    expect(outlineState.sections).toHaveLength(2);
    const outlineExport = (await outlineWeb.handlers.exportHtml.invoke(
      null,
      callCtx,
    )) as { html: string };
    expect(outlineExport.html).not.toContain(DECK_PLAN_SENTINEL);
    expect(outlineExport.html).not.toContain(SECTION_PLAN_SENTINEL);
    await outlineSession.close();

    // Failing template source clears component cache
    const { loadCachedTemplateComponent, getHostModules } =
      await import("../src/render.js");
    await expect(
      loadCachedTemplateComponent("export default 123;", getHostModules()),
    ).rejects.toThrow();
  });

  it("handles large decks (> 120 KiB inline) over real @ipab/web-app RPC and streaming /resources/*", async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const baseFiles = createSampleFiles();
    const files: Record<string, Uint8Array> = { ...baseFiles };
    const largeSvgs: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const padded = String(i).padStart(2, "0");
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><!-- ${"d".repeat(3200)} --><text x="10" y="20">Diagram ${padded}</text></svg>`;
      largeSvgs.push(svg);
      files[`assets/diagram-${padded}.svg`] = encode(svg);
    }
    const largeBinarySvg = `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${"z".repeat(80_000)} --></svg>`;
    files["assets/huge.svg"] = encode(largeBinarySvg);

    const slides = Array.from({ length: 25 }, (_, idx) => {
      const n = idx + 1;
      if (n <= 12) {
        const padded = String(n).padStart(2, "0");
        return {
          id: `slide-${padded}`,
          template: "title-hero",
          notes: `Notes for slide ${padded}`,
          data: {
            headline: `Slide ${padded}: Architecture Deep Dive`,
            subtitle: `Detailed discussion ${"summary ".repeat(20)}`,
            logo: `assets/diagram-${padded}.svg`,
          },
        };
      }
      return {
        id: `slide-${String(n).padStart(2, "0")}`,
        template: "bullet-list",
        notes: `Bullet notes ${n}`,
        data: {
          heading: `Section Topic ${n}`,
          items: [
            `Point A for slide ${n}`,
            `Point B for slide ${n}`,
            `Point C for slide ${n}`,
          ],
        },
      };
    });

    files["deck.yaml"] = encode(
      YAML.stringify({
        version: 2,
        title: "Large Silvermoon Sharing Deck",
        description: "25 slides + 12 large SVGs",
        reveal: { transition: "slide", width: 1280, height: 720 },
        sections: [
          {
            id: "sec-main",
            title: "Main Presentation",
            slides,
          },
        ],
      }),
    );

    const { storage, bundleCid } = createMemoryStorage(files);
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });
    const web = slidesWeb(session);
    const controller = new AbortController();
    let appUrl = "";
    const serverTask = runWebApp({
      context: {
        appCid: "app-cid",
        readFile: () =>
          Promise.resolve(
            new ReadableStream<Uint8Array>({
              start(s) {
                s.enqueue(new TextEncoder().encode("<html></html>"));
                s.close();
              },
            }),
          ),
      },
      frontendRoot: web.frontendRoot,
      handlers: web.handlers,
      readResource: web.readResource,
      openBrowser: false,
      handleSignals: false,
      signal: controller.signal,
      onDiagnostic: () => {},
      onListening(url) {
        appUrl = url;
      },
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const check = () => {
          if (appUrl) resolve();
          else if (Date.now() - started > 5000)
            reject(new Error("Web app failed to start"));
          else setTimeout(check, 10);
        };
        check();
      });

      const hostHtml = await (await fetch(appUrl)).text();
      const secret = hostHtml.match(/nonce="([^"]+)"/)![1]!;
      const origin = new URL(appUrl).origin;
      const post = async (endpoint: string, body: unknown) => {
        const res = await fetch(new URL(endpoint, appUrl), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            "X-IPAB-Web": secret,
          },
          body: JSON.stringify(body),
        });
        return (await res.json()) as Record<string, unknown>;
      };

      const sessionId = (await post("/session", {})).session as string;

      // 1. getDeckState succeeds well below limit and uses streaming resource URLs
      const stateReply = await post("/call", {
        session: sessionId,
        id: "c1",
        method: "getDeckState",
        input: null,
      });
      expect(stateReply.type).toBe("result");
      const deckState = stateReply.value as {
        slides: unknown[];
        sectionsHtml: string;
      };
      expect(deckState.slides).toHaveLength(25);
      expect(deckState.sectionsHtml).toContain(
        "/resources/bundle/assets/diagram-01.svg?rev=0",
      );
      expect(deckState.sectionsHtml).not.toContain(
        "data:image/svg+xml;base64,",
      );

      // 2. Streaming bundle asset works via /resources/bundle/*
      const assetRes = await fetch(
        new URL("resources/bundle/assets/diagram-01.svg?rev=0", appUrl),
      );
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe("image/svg+xml");
      expect(await assetRes.text()).toBe(largeSvgs[0]);

      // 3. Streaming standalone HTML export works via /resources/export.html
      const exportRes = await fetch(new URL("resources/export.html", appUrl));
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get("content-disposition")).toBe(
        'attachment; filename="large-silvermoon-sharing-deck.html"',
      );
      const exportHtmlText = await exportRes.text();
      expect(Buffer.byteLength(exportHtmlText, "utf8")).toBeGreaterThan(
        64 * 1024,
      );
      expect(exportHtmlText).toContain("data:image/svg+xml;base64,");
      expect(exportHtmlText).toContain("Slide 12: Architecture Deep Dive");

      // 4. Backwards-compatible exportHtml and readAsset (> 64 KiB) RPCs also succeed
      const rpcExport = await post("/call", {
        session: sessionId,
        id: "c2",
        method: "exportHtml",
        input: null,
      });
      expect(rpcExport.type).toBe("result");
      expect((rpcExport.value as { html: string }).html.length).toBeGreaterThan(
        64 * 1024,
      );

      const rpcAsset = await post("/call", {
        session: sessionId,
        id: "c3",
        method: "readAsset",
        input: { path: "assets/huge.svg" },
      });
      expect(rpcAsset.type).toBe("result");
      expect(
        (rpcAsset.value as { base64: string }).base64.length,
      ).toBeGreaterThan(64 * 1024);
    } finally {
      controller.abort();
      await serverTask.catch(() => {});
      await session.close();
    }
  });
});
