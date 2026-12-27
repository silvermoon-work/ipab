import {
  defineEditor,
  type BundleCodec,
  type EditorOperator,
  type ViewerQuery,
} from "@ipab/open-sdk/editor";
import { readViewerFile } from "@ipab/open-sdk/viewer";
import { z } from "zod";
import documentType from "../../schemas/document.json" with { type: "json" };
import {
  documentSchema,
  OPEN_APP_VIEW_URI,
  type DocumentModel,
} from "../shared/model.js";

export { supportedTypes } from "@ipab/open-sdk/editor";

const MAX_DOCUMENT_BYTES = 1024 * 1024;
const emptyInputSchema = z.object({}).strict();

const documentCodec: BundleCodec<DocumentModel> = {
  type: documentType,
  async load(bundle, { signal }) {
    const bytes = await readViewerFile(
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
};

const readDocumentQuery: ViewerQuery<DocumentModel, Record<string, never>> = {
  description: "Read the current document title and content.",
  input: emptyInputSchema,
  viewUri: OPEN_APP_VIEW_URI,
  execute: (model) => ({ content: [], structuredContent: { ...model } }),
};

const updateDocumentOperator: EditorOperator<DocumentModel, DocumentModel> = {
  description: "Update the document title and content in the Open session.",
  input: documentSchema,
  apply: (_prev, input) => ({
    model: {
      title: input.title,
      text: input.text,
    },
  }),
};

export const documentEditor = defineEditor<
  DocumentModel,
  { read_document: Record<string, never> },
  { update_document: DocumentModel }
>({
  name: "open-app",
  version: "0.1.0",
  model: documentSchema,
  codecs: [documentCodec],
  queries: {
    read_document: readDocumentQuery,
  },
  operators: {
    update_document: updateDocumentOperator,
  },
  views: [
    {
      resourceUri: OPEN_APP_VIEW_URI,
      name: "editor-view",
      description: "Editable document view for this IPAB Open App.",
      entry: "resources/mcp/editor.html",
    },
  ],
});
