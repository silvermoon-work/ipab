import { readBoundedStream, type IpabAppContext } from "@ipab/app-sdk";
import { z } from "zod";
import { normalizeAssetPath } from "./assets.js";
import type { McpAppToolBinding, McpAppToolResult } from "./types.js";

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView protocol.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export const EMBEDDED_VIEW_PROTOCOL = "ipab.embedded-view/v1" as const;

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView tool name.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export const DEFAULT_EMBEDDED_VIEW_TOOL_NAME =
  "ipab_embedded_view_load" as const;

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView byte limit.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export const DEFAULT_MAX_EMBEDDED_VIEW_BYTES = 512 * 1024;

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView hard byte cap.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export const MAX_EMBEDDED_VIEW_BYTES_CAP = 768 * 1024;

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView child CSP.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export const EMBEDDED_VIEW_CHILD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'" as const;

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView mode.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export type EmbeddedViewMode = "html" | "module";

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView entry.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewEntry {
  readonly cid: string;
  readonly entry: string;
  readonly mode?: EmbeddedViewMode;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView normalized entry.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface NormalizedEmbeddedViewEntry {
  readonly cid: string;
  readonly entry: string;
  readonly mode: EmbeddedViewMode;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView registry options.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewRegistryOptions {
  readonly initialEntries?: readonly EmbeddedViewEntry[];
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView registry.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface EmbeddedViewRegistry {
  readonly revoked: boolean;
  allow(entry: EmbeddedViewEntry): NormalizedEmbeddedViewEntry;
  disallow(cid: string, entry: string): boolean;
  clear(): void;
  revoke(): void;
  has(cid: string, entry: string): boolean;
  get(cid: string, entry: string): NormalizedEmbeddedViewEntry | undefined;
  list(): readonly NormalizedEmbeddedViewEntry[];
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView tool options.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export interface CreateEmbeddedViewToolOptions {
  readonly context: Pick<IpabAppContext, "get">;
  readonly registry: EmbeddedViewRegistry;
  readonly toolName?: string;
  readonly maxBytes?: number;
}

const CID_PATTERN = /^[A-Za-z0-9]{1,256}$/;
const MODULE_EXTENSION_PATTERN = /\.(?:mjs|js)$/i;
const WHITESPACE_STICKY = /\s+/y;
const COMMENT_STICKY = /<!--[\s\S]*?-->/y;
const DOCTYPE_STICKY = /<!doctype\b[^>]*>/iy;
const HTML_TAG_STICKY = /<html(?:\s[^>]*)?>/iy;
const HEAD_TAG_STICKY = /<head(?:\s[^>]*)?>/iy;

const embeddedViewLoadInputSchema = z
  .object({
    cid: z.string().min(1).max(256),
    entry: z.string().min(1).max(512),
  })
  .strict();

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView helper.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function validateEmbeddedViewCid(cid: string): string {
  if (typeof cid !== "string" || cid.length === 0 || cid.length > 256) {
    throw new Error(
      "Embedded view CID must be a non-empty string of 1 to 256 ASCII alphanumeric characters.",
    );
  }
  if (!CID_PATTERN.test(cid)) {
    throw new Error(
      `Invalid embedded view CID "${cid}": only ASCII alphanumeric characters are allowed.`,
    );
  }
  return cid;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView helper.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function normalizeEmbeddedViewEntry(entry: string): string {
  if (typeof entry !== "string") {
    throw new Error("Embedded view entry path must be a non-empty string.");
  }
  if (entry.includes("%")) {
    throw new Error(
      `Invalid embedded view entry path "${entry}": percent-encoding is not allowed.`,
    );
  }
  return normalizeAssetPath(entry);
}

function inferEmbeddedViewMode(
  normalizedEntry: string,
  mode?: EmbeddedViewMode,
): EmbeddedViewMode {
  if (mode === "html" || mode === "module") {
    return mode;
  }
  return MODULE_EXTENSION_PATTERN.test(normalizedEntry) ? "module" : "html";
}

function makeRegistryKey(cid: string, normalizedEntry: string): string {
  return `${cid}\0${normalizedEntry}`;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView registry factory.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function createEmbeddedViewRegistry(
  options?: EmbeddedViewRegistryOptions | readonly EmbeddedViewEntry[],
): EmbeddedViewRegistry {
  const entries = new Map<string, NormalizedEmbeddedViewEntry>();
  let isRevoked = false;

  function allow(entry: EmbeddedViewEntry): NormalizedEmbeddedViewEntry {
    if (isRevoked) {
      throw new Error(
        "Embedded view registry has been revoked for this session.",
      );
    }
    const cid = validateEmbeddedViewCid(entry.cid);
    const normalizedEntry = normalizeEmbeddedViewEntry(entry.entry);
    const mode = inferEmbeddedViewMode(normalizedEntry, entry.mode);
    const record: NormalizedEmbeddedViewEntry = Object.freeze({
      cid,
      entry: normalizedEntry,
      mode,
    });
    entries.set(makeRegistryKey(cid, normalizedEntry), record);
    return record;
  }

  function tryKey(cid: string, entry: string): string | null {
    try {
      const validCid = validateEmbeddedViewCid(cid);
      const validEntry = normalizeEmbeddedViewEntry(entry);
      return makeRegistryKey(validCid, validEntry);
    } catch {
      return null;
    }
  }

  const initialEntries: readonly EmbeddedViewEntry[] | undefined =
    Array.isArray(options)
      ? (options as readonly EmbeddedViewEntry[])
      : (options as EmbeddedViewRegistryOptions | undefined)?.initialEntries;
  if (initialEntries) {
    for (const item of initialEntries) {
      allow(item);
    }
  }

  return {
    get revoked() {
      return isRevoked;
    },
    allow,
    disallow(cid: string, entry: string): boolean {
      if (isRevoked) return false;
      const key = tryKey(cid, entry);
      if (key === null) return false;
      return entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
    revoke(): void {
      isRevoked = true;
      entries.clear();
    },
    has(cid: string, entry: string): boolean {
      if (isRevoked) return false;
      const key = tryKey(cid, entry);
      if (key === null) return false;
      return entries.has(key);
    },
    get(cid: string, entry: string): NormalizedEmbeddedViewEntry | undefined {
      if (isRevoked) return undefined;
      const key = tryKey(cid, entry);
      if (key === null) return undefined;
      return entries.get(key);
    },
    list(): readonly NormalizedEmbeddedViewEntry[] {
      if (isRevoked) return [];
      return Object.freeze([...entries.values()]);
    },
  };
}

function matchSticky(
  text: string,
  pattern: RegExp,
  pos: number,
): RegExpExecArray | null {
  pattern.lastIndex = pos;
  return pattern.exec(text);
}

function skipPrologTrivia(html: string, start: number): number {
  let pos = start;
  for (;;) {
    const ws = matchSticky(html, WHITESPACE_STICKY, pos);
    if (ws) {
      pos += ws[0].length;
      continue;
    }
    const comment = matchSticky(html, COMMENT_STICKY, pos);
    if (comment) {
      pos += comment[0].length;
      continue;
    }
    return pos;
  }
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView CSP injector.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function injectEmbeddedViewCsp(html: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${EMBEDDED_VIEW_CHILD_CSP}">`;

  let pos = html.startsWith("\uFEFF") ? 1 : 0;
  pos = skipPrologTrivia(html, pos);

  let doctypeEnd: number | null = null;
  const doctypeMatch = matchSticky(html, DOCTYPE_STICKY, pos);
  if (doctypeMatch !== null) {
    doctypeEnd = pos + doctypeMatch[0].length;
    pos = skipPrologTrivia(html, doctypeEnd);
  }

  let htmlTagEnd: number | null = null;
  const htmlMatch = matchSticky(html, HTML_TAG_STICKY, pos);
  if (htmlMatch !== null) {
    htmlTagEnd = pos + htmlMatch[0].length;
    pos = skipPrologTrivia(html, htmlTagEnd);
  }

  const headMatch = matchSticky(html, HEAD_TAG_STICKY, pos);
  if (headMatch !== null) {
    const insertAt = pos + headMatch[0].length;
    return `${html.slice(0, insertAt)}${metaTag}${html.slice(insertAt)}`;
  }

  if (htmlTagEnd !== null) {
    return `${html.slice(0, htmlTagEnd)}<head>${metaTag}</head>${html.slice(htmlTagEnd)}`;
  }

  if (doctypeEnd !== null) {
    return `${html.slice(0, doctypeEnd)}${metaTag}${html.slice(doctypeEnd)}`;
  }

  return `${metaTag}\n${html}`;
}

function escapeInlineScriptSource(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

function buildModuleBootstrapScript(): string {
  return `(function(){
var PROTOCOL=${JSON.stringify(EMBEDDED_VIEW_PROTOCOL)};
var activeInstanceId=null;
var cleanupFn=null;
var resizeObserver=null;
var connected=false;
function post(msg){
  if(activeInstanceId&&msg.instanceId===undefined){msg.instanceId=activeInstanceId;}
  window.parent.postMessage(msg,"*");
}
function formatErr(err){
  if(err&&typeof err==="object"&&typeof err.message==="string"&&err.message){return err.message;}
  return String(err||"Embedded view runtime error");
}
function reportError(message,code){
  var msg={protocol:PROTOCOL,type:"error",message:String(message||"Embedded view error")};
  if(typeof code==="string"&&code){msg.code=code;}
  post(msg);
}
function reportHeight(height){
  var n=Number(height);
  if(!Number.isFinite(n)||n<=0){return;}
  post({protocol:PROTOCOL,type:"resize",height:Math.round(n)});
}
window.addEventListener("error",function(ev){
  reportError(ev&&(ev.error?formatErr(ev.error):ev.message)||"Uncaught error","UNCAUGHT_ERROR");
});
window.addEventListener("unhandledrejection",function(ev){
  reportError(ev?formatErr(ev.reason):"Unhandled promise rejection","UNHANDLED_REJECTION");
});
function startResizeObserver(el){
  if(resizeObserver||typeof ResizeObserver!=="function"||!el){return;}
  resizeObserver=new ResizeObserver(function(){
    var h=Math.max(el.scrollHeight||0,document.documentElement?document.documentElement.scrollHeight:0);
    if(h>0){reportHeight(h);}
  });
  resizeObserver.observe(el);
}
function connect(onRender){
  if(typeof onRender!=="function"){
    reportError("ipabEmbeddedView.connect requires a render function","INVALID_CONNECT");
    return;
  }
  if(connected){return;}
  connected=true;
  var container=document.getElementById("app")||document.body;
  var renderSeq=0;
  startResizeObserver(container);
  window.addEventListener("message",function(ev){
    if(ev.source!==window.parent){return;}
    var data=ev.data;
    if(!data||typeof data!=="object"||data.protocol!==PROTOCOL||data.type!=="render"){return;}
    if(typeof data.instanceId==="string"){activeInstanceId=data.instanceId;}
    var seq=++renderSeq;
    try{
      if(typeof cleanupFn==="function"){
        var prev=cleanupFn;
        cleanupFn=null;
        prev();
      }
      var res=onRender({container:container,payload:data.payload,reportHeight:reportHeight,reportError:reportError});
      Promise.resolve(res).then(function(nextCleanup){
        if(seq!==renderSeq){
          if(typeof nextCleanup==="function"){try{nextCleanup();}catch(_){}}
          return;
        }
        if(typeof nextCleanup==="function"){cleanupFn=nextCleanup;}
        var h=Math.max(container.scrollHeight||0,document.documentElement?document.documentElement.scrollHeight:0);
        if(h>0){reportHeight(h);}
      },function(err){
        if(seq===renderSeq){reportError(formatErr(err),"RENDER_ERROR");}
      });
    }catch(err){
      reportError(formatErr(err),"RENDER_ERROR");
    }
  });
  post({protocol:PROTOCOL,type:"ready"});
}
window.ipabEmbeddedView=Object.freeze({
  protocol:PROTOCOL,
  get container(){return document.getElementById("app")||document.body;},
  connect:connect,
  reportError:reportError,
  reportHeight:reportHeight,
  reportResize:reportHeight
});
})();`;
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView module wrapper.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function wrapEmbeddedViewModule(source: string): string {
  const escapedSource = escapeInlineScriptSource(source);
  const bootstrap = buildModuleBootstrapScript();
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${EMBEDDED_VIEW_CHILD_CSP}">`,
    "<style>html,body{margin:0;padding:0;box-sizing:border-box;}*,*::before,*::after{box-sizing:inherit;}</style>",
    "</head>",
    "<body>",
    '<div id="app"></div>',
    `<script>${bootstrap}</script>`,
    `<script type="module">\n${escapedSource}\n</script>`,
    "</body>",
    "</html>",
  ].join("");
}

function errorResult(message: string): McpAppToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

/**
 * @deprecated Legacy single-file `srcdoc` EmbeddedView MCP tool factory.
 * Use Embedded App Session over HTTP(S) (`createEmbeddedSessionHostBridge`) instead.
 */
export function createEmbeddedViewTool(
  options: CreateEmbeddedViewToolOptions,
): McpAppToolBinding {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_EMBEDDED_VIEW_BYTES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_EMBEDDED_VIEW_BYTES_CAP
  ) {
    throw new Error(
      `maxBytes must be a safe integer between 1 and ${String(MAX_EMBEDDED_VIEW_BYTES_CAP)}.`,
    );
  }

  const toolName = options.toolName ?? DEFAULT_EMBEDDED_VIEW_TOOL_NAME;
  if (typeof toolName !== "string" || toolName.trim().length === 0) {
    throw new Error("Embedded view toolName must be a non-empty string.");
  }

  const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  return {
    name: toolName,
    description:
      "Load an authorized embedded view HTML or ESM document from the IPAB content store.",
    inputSchema: embeddedViewLoadInputSchema,
    visibility: ["app"],
    annotations: { readOnlyHint: true },
    handler: async (rawInput, toolContext): Promise<McpAppToolResult> => {
      if (options.registry.revoked) {
        return errorResult(
          "Embedded view registry has been revoked for this session.",
        );
      }

      const parsed = embeddedViewLoadInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return errorResult(
          "Invalid embedded view request: expected strict { cid, entry } strings.",
        );
      }

      let validCid: string;
      let normalizedEntry: string;
      try {
        validCid = validateEmbeddedViewCid(parsed.data.cid);
        normalizedEntry = normalizeEmbeddedViewEntry(parsed.data.entry);
      } catch (error) {
        return errorResult(
          error instanceof Error
            ? error.message
            : "Invalid embedded view parameters.",
        );
      }

      const authorized = options.registry.get(validCid, normalizedEntry);
      if (!authorized) {
        return errorResult(
          `Embedded view "${validCid}/${normalizedEntry}" is not authorized in this session.`,
        );
      }

      const signal = toolContext.signal;
      if (signal?.aborted) {
        return errorResult(
          signal.reason instanceof Error
            ? signal.reason.message
            : "Embedded view load was aborted.",
        );
      }

      const checkStillAuthorized = (): McpAppToolResult | null => {
        if (options.registry.revoked) {
          return errorResult(
            "Embedded view registry has been revoked for this session.",
          );
        }
        if (!options.registry.has(authorized.cid, authorized.entry)) {
          return errorResult(
            `Embedded view "${authorized.cid}/${authorized.entry}" is no longer authorized in this session.`,
          );
        }
        return null;
      };

      try {
        const node = await options.context.get(
          authorized.cid,
          authorized.entry,
          signal ? { signal } : undefined,
        );
        const authErrorAfterGet = checkStillAuthorized();
        if (authErrorAfterGet) {
          if (node.type === "file") {
            await node.content.cancel().catch(() => {});
          }
          return authErrorAfterGet;
        }
        if (node.type !== "file") {
          return errorResult(
            `Embedded view "${authorized.cid}/${authorized.entry}" is a ${node.type}, expected a file.`,
          );
        }

        const bytes = await readBoundedStream(
          node.content,
          maxBytes,
          signal ? { signal } : undefined,
        );
        const authErrorAfterRead = checkStillAuthorized();
        if (authErrorAfterRead) {
          return authErrorAfterRead;
        }

        let decoded: string;
        try {
          decoded = utf8Decoder.decode(bytes);
        } catch {
          return errorResult(
            `Embedded view "${authorized.cid}/${authorized.entry}" is not valid UTF-8.`,
          );
        }

        const finalHtml =
          authorized.mode === "module"
            ? wrapEmbeddedViewModule(decoded)
            : injectEmbeddedViewCsp(decoded);

        const byteLength = Buffer.byteLength(finalHtml, "utf8");
        if (byteLength > MAX_EMBEDDED_VIEW_BYTES_CAP) {
          return errorResult(
            `Embedded view "${authorized.cid}/${authorized.entry}" exceeds the maximum wrapped size of ${String(MAX_EMBEDDED_VIEW_BYTES_CAP)} bytes (${String(byteLength)} bytes).`,
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `Loaded embedded view ${authorized.cid}/${authorized.entry} (${String(byteLength)} bytes)`,
            },
          ],
          structuredContent: {
            protocol: EMBEDDED_VIEW_PROTOCOL,
            cid: authorized.cid,
            entry: authorized.entry,
            html: finalHtml,
            byteLength,
          },
        };
      } catch (error) {
        return errorResult(
          error instanceof Error
            ? error.message
            : "Failed to load embedded view.",
        );
      }
    },
  };
}
