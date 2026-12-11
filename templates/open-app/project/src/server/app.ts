import {
  defineAction,
  defineEditor,
  defineFormat,
  defineModel,
  defineOpenApp,
  readOpenFile,
} from "@ipab/open-sdk";
import { defineMcpApp } from "@ipab/open-sdk/mcp-apps";
import { z } from "zod";
import documentType from "../../schemas/document.json" with { type: "json" };
import {
  documentSchema,
  OPEN_APP_VIEW_URI,
  type DocumentModel,
} from "../shared/model.js";

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const emptyInputSchema = z.object({}).strict();

const documentModel = defineModel<DocumentModel>({
  parse: (value) => documentSchema.parse(value),
});

const documentFormat = defineFormat({
  type: documentType,
  model: documentModel,
  async load(bundle, { signal }) {
    const bytes = await readOpenFile(
      await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
      MAX_DOCUMENT_BYTES,
      signal,
    );
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    return documentSchema.parse(parsed);
  },
  save(value, { bundle, signal }) {
    signal?.throwIfAborted();
    const encoded = new TextEncoder().encode(
      `${JSON.stringify(documentSchema.parse(value), null, 2)}\n`,
    );
    if (encoded.byteLength > MAX_DOCUMENT_BYTES) {
      throw new Error("Document exceeds 1 MiB limit.");
    }
    return { [bundle.manifest.entry]: encoded };
  },
});

const readDocumentAction = defineAction({
  kind: "read",
  model: documentModel,
  input: emptyInputSchema,
  output: documentSchema,
  run: ({ model }) => model,
});

const updateDocumentAction = defineAction({
  kind: "write",
  model: documentModel,
  input: documentSchema,
  output: documentSchema,
  run: ({ model, input }) => {
    model.title = input.title;
    model.text = input.text;
    return model;
  },
});

const documentEditor = defineEditor({
  id: "document",
  model: documentModel,
  formats: [documentFormat],
  actions: {
    read_document: readDocumentAction,
    update_document: updateDocumentAction,
  },
});

export const openApp = defineOpenApp({
  editors: [documentEditor],
});

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character] ?? character,
  );
}

export const openMcpApp = defineMcpApp({
  serverInfo: { name: "open-app", version: "0.1.0" },
  views: [
    {
      name: "editor-view",
      description: "Editable document view for this IPAB Open App.",
      resourceUri: OPEN_APP_VIEW_URI,
      async renderHtml(session, { readAppAsset, signal }) {
        if (readAppAsset) {
          const bytes = await readAppAsset(
            "resources/mcp/editor.html",
            signal ? { signal } : {},
          );
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        const model = documentSchema.parse(session.model);
        return `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>${escapeHtml(model.title || "Open App")}</title></head><body><h1>${escapeHtml(model.title || "Open App")}</h1><pre>${escapeHtml(model.text)}</pre></body></html>`;
      },
    },
  ],
  tools: [
    {
      name: "read_document",
      description: "Read the current document title, content, and revision.",
      inputSchema: emptyInputSchema,
      viewUri: OPEN_APP_VIEW_URI,
      visibility: ["model", "app"],
      annotations: { readOnlyHint: true },
      handler: (_input, { session }) => {
        const snapshot = session.snapshot();
        const model = documentSchema.parse(snapshot.model);
        const payload = {
          model,
          revision: snapshot.revision,
          readOnly: session.readOnly,
          status: session.status,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      },
    },
    {
      name: "update_document",
      description: "Update the document title and content in the Open session.",
      inputSchema: documentSchema,
      viewUri: OPEN_APP_VIEW_URI,
      visibility: ["model", "app"],
      async handler(rawInput, { session, signal }) {
        const input = documentSchema.parse(rawInput);
        await session.invoke("update_document", input, signal);
        const snapshot = session.snapshot();
        const model = documentSchema.parse(snapshot.model);
        const payload = {
          model,
          revision: snapshot.revision,
          readOnly: session.readOnly,
          status: session.status,
        };
        return {
          content: [
            {
              type: "text",
              text: `Updated document to revision ${String(snapshot.revision)}.`,
            },
          ],
          structuredContent: payload,
        };
      },
    },
  ],
});
