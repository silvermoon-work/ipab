import {
  buildThemeCss,
  createDefaultHostModules,
  DARK_THEME_TOKENS,
  DEFAULT_THEME_TOKENS,
  loadSlideTemplateFromSource,
  normalizeAssetPath,
  parseSlideTemplate,
  renderSlideToHtml,
} from "@ipab/slides-spec";
import type { RunBundleViewerOptions } from "@ipab/bundle-viewer";
import type { TemplateViewData } from "../shared/model.js";

const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_STYLE_BYTES = 512 * 1024;

type PrepareContext = Parameters<
  NonNullable<RunBundleViewerOptions["prepareData"]>
>[1];

async function readBoundedText(
  context: PrepareContext,
  path: string,
  maxBytes: number,
  label: string,
): Promise<string> {
  const { signal } = context;
  signal.throwIfAborted();
  const stream = await context.readFile(path);
  const chunks: Uint8Array[] = [];
  let size = 0;
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        size += chunk.byteLength;
        if (size > maxBytes) {
          throw new Error(
            `${label} "${path}" exceeds the viewer's ${String(maxBytes / 1024)} KiB limit.`,
          );
        }
        chunks.push(chunk);
      },
    }),
    { signal },
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export async function prepareTemplate(
  data: unknown,
  context: PrepareContext,
): Promise<TemplateViewData> {
  const { signal } = context;
  const manifest = parseSlideTemplate(data);
  signal.throwIfAborted();

  const entrySource = await readBoundedText(
    context,
    manifest.implementation.entry,
    MAX_ENTRY_BYTES,
    "Template entry",
  );

  const styleParts: string[] = [];
  for (const stylePath of manifest.implementation.styles ?? []) {
    const css = await readBoundedText(
      context,
      stylePath,
      MAX_STYLE_BYTES,
      "Template stylesheet",
    );
    styleParts.push(css);
  }
  const templateCss = styleParts.join("\n").trim();

  signal.throwIfAborted();
  const host = createDefaultHostModules();
  const component = await loadSlideTemplateFromSource(entrySource, host);
  const exampleHtml = renderSlideToHtml(
    component,
    {
      data: manifest.example,
      resolveAsset: normalizeAssetPath,
      meta: {
        slideId: "example",
        slideIndex: 0,
        slideCount: 1,
        deckTitle: manifest.title,
        templateId: manifest.id,
      },
    },
    host,
  );

  return {
    manifest,
    exampleHtml,
    templateCss,
    entrySource,
    lightThemeCss: buildThemeCss(DEFAULT_THEME_TOKENS),
    darkThemeCss: buildThemeCss(DARK_THEME_TOKENS),
  };
}
