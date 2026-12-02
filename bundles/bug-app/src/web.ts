import { randomUUID } from "node:crypto";
import { defineWebAppMethod } from "@ipab/web-app";
import type { OpenSession } from "@ipab/open-sdk";
import { z } from "zod";
import {
  CHUNK_SIZE,
  MEDIA_LIMIT,
  bugModel,
  bugSchema,
  decodeBase64,
  mediaSchema,
  referencedMedia,
  updateSchema,
} from "./model.js";

const reply = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: z.json() }).strict(),
  z.object({ ok: z.literal(false), error: z.string() }).strict(),
]);
async function respond(
  operation: () => unknown,
): Promise<z.infer<typeof reply>> {
  try {
    return { ok: true, value: z.json().parse(await operation()) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { ok: false as const, error: error.message };
  }
}
const uploadSchema = z
  .object({
    previous: bugSchema,
    section: z.number().int().min(0).max(25),
    media: mediaSchema.omit({ path: true }),
    size: z.number().int().positive().max(MEDIA_LIMIT),
  })
  .strict();
const chunkSchema = z
  .object({
    id: z.string().uuid(),
    offset: z.number().int().nonnegative(),
    data: z.string().max((CHUNK_SIZE * 4) / 3),
  })
  .strict();
const mediaRequest = z
  .object({
    path: mediaSchema.shape.path,
    offset: z.number().int().nonnegative(),
  })
  .strict();
export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}
export function renderBug(title: string, cid: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} | Bug desk</title><link rel="stylesheet" href="bug.css"></head>
<body><header><a class="brand" href="#main">Bug desk<span>IPAB</span></a><span id="revision">Immutable input, editable session</span></header>
<main id="main"><div class="intro"><div><p class="context">Bug report</p><h1>${escapeHtml(title)}</h1></div><p class="hint">Make the failure reproducible.<br>Keep the evidence with the report.</p></div>
<p id="status" role="status" aria-live="polite">Connecting to the editor...</p>
<form id="bug"><fieldset id="fields" disabled><div class="identity"><label class="wide">Title<input id="title" maxlength="240" required></label>
<label>Product<input id="product" maxlength="120" placeholder="Product name"></label><label>Product version<input id="product-version" maxlength="120" placeholder="Build or release"></label>
<label>Priority<select id="priority"><option value="">Not triaged</option><option value="P0">P0 - Immediate</option><option value="P1">P1 - Next</option><option value="P2">P2 - Planned</option><option value="P3">P3 - Backlog</option><option value="P4">P4 - Optional</option></select></label>
<label>Severity<select id="severity"><option value="">Not assessed</option><option value="blocker">Blocker - Cannot proceed</option><option value="critical">Critical - Severe impact</option><option value="major">Major - Core function broken</option><option value="minor">Minor - Limited impact</option><option value="trivial">Trivial - Cosmetic</option></select></label>
<label class="wide">Environment<textarea id="environment" rows="2" maxlength="2000" placeholder="OS, browser, device, configuration"></textarea></label></div>
<section class="repro"><h2>Reproduce the failure</h2><ol id="steps"></ol><button id="add-step" type="button" class="secondary">Add step</button></section>
<div class="comparison"><section class="expected"><h2>Expected result</h2><div id="expected"></div></section><section class="actual"><h2>Actual result</h2><div id="actual"></div></section></div>
<div class="actions"><button type="submit">Apply changes</button><button type="button" id="checkpoint">Save checkpoint</button><button type="button" id="finish">Save and finish</button><button type="button" id="reload" class="secondary">Reload report</button><button type="button" id="cancel" class="secondary danger">Cancel session</button></div></fieldset></form>
<label id="saved-label" hidden>Saved Bundle CID<textarea id="saved" readonly rows="2"></textarea></label>
<footer><details><summary>Input Bundle</summary><code>${escapeHtml(cid)}</code></details><p>Apply changes updates this session. A checkpoint creates an immutable Bundle; it does not publish to a Swarm. Pin its CID before closing if it must survive cancellation. Closing the tab does not finish the session.</p><p>PNG, JPEG, GIF, WebP, MP4 and WebM. Up to 32 MiB of media per report. No external media requests.</p></footer></main><script src="bug.js" defer></script></body></html>`;
}
export function bugWeb(session: OpenSession<unknown>) {
  let upload:
    | {
        id: string;
        input: z.infer<typeof uploadSchema>;
        chunks: Uint8Array[];
        received: number;
        expires: number;
      }
    | undefined;
  function active(id: string) {
    if (!upload || upload.id !== id || upload.expires < Date.now())
      throw new Error("Upload expired or was replaced. Choose the file again.");
    upload.expires = Date.now() + 120_000;
    return upload;
  }
  let mediaRevision = -1;
  let mediaCache = new Map<string, Buffer>();
  function method(operation: (value: unknown, signal: AbortSignal) => unknown) {
    return defineWebAppMethod({
      request: z.json(),
      response: reply,
      handle: (value, { signal }) => respond(() => operation(value, signal)),
    });
  }
  return {
    frontendRoot: "resources/web",
    handlers: {
      read_bug: method(() => ({
        bug: bugModel.parse(session.model).bug,
        revision: session.revision,
      })),
      update_bug: method(async (value, signal) =>
        session.invoke("update_bug", updateSchema.parse(value), signal),
      ),
      upload_start: method((value) => {
        const input = uploadSchema.parse(value);
        if (upload && upload.expires >= Date.now())
          throw new Error(
            "Another upload is in progress. Retry after it completes.",
          );
        upload = {
          id: randomUUID(),
          input,
          chunks: [],
          received: 0,
          expires: Date.now() + 120_000,
        };
        return { id: upload.id };
      }),
      upload_chunk: method((value) => {
        const input = chunkSchema.parse(value);
        const pending = active(input.id);
        const bytes = decodeBase64(input.data);
        if (
          !bytes.length ||
          input.offset !== pending.received ||
          pending.received + bytes.length > pending.input.size
        )
          throw new Error(
            "Upload chunk is empty, out of order or exceeds the declared file size.",
          );
        pending.chunks.push(bytes);
        pending.received += bytes.length;
        return { received: pending.received };
      }),
      upload_finish: method(async (value, signal) => {
        const pending = active(z.string().parse(value));
        if (pending.received !== pending.input.size)
          throw new Error("Upload is incomplete.");
        try {
          return await session.invoke(
            "attach_media",
            {
              previous: pending.input.previous,
              section: pending.input.section,
              media: pending.input.media,
              data: Buffer.concat(pending.chunks).toString("base64"),
            },
            signal,
          );
        } finally {
          upload = undefined;
        }
      }),
      upload_cancel: method((value) => {
        active(z.string().parse(value));
        upload = undefined;
        return null;
      }),
      read_media: method((value) => {
        const { path, offset } = mediaRequest.parse(value);
        if (mediaRevision !== session.revision) {
          const model = bugModel.parse(session.model);
          mediaCache = new Map(
            referencedMedia(model.bug).map((ref) => [
              ref.path,
              Buffer.from(model.media[ref.path]!, "base64"),
            ]),
          );
          mediaRevision = session.revision;
        }
        const data = mediaCache.get(path);
        if (!data)
          throw new Error("This media file is not referenced by the Bug.");
        if (offset >= data.length || offset % CHUNK_SIZE !== 0)
          throw new Error("Invalid media chunk offset.");
        return {
          data: Buffer.from(
            data.subarray(offset, offset + CHUNK_SIZE),
          ).toString("base64"),
          size: data.length,
        };
      }),
      checkpoint: method((_value, signal) => session.checkpoint({ signal })),
      finish: method((_value, signal) => session.finish({ signal })),
      cancel: method(() => session.cancel()),
    },
    renderFrontend: () =>
      Promise.resolve(
        renderBug(bugModel.parse(session.model).bug.title, session.bundle.cid),
      ),
  };
}
