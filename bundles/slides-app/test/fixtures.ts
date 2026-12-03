import { encodeSchema } from "@ipab/bundle/data";
import type { OpenBundleReader, OpenStorage } from "@ipab/open-sdk";
import {
  SLIDE_DECK_PROTOCOL_VERSION,
  slideDeckType,
  stringifySlideDeck,
  stringifySlideTemplate,
  type SlideDeckDocument,
  type SlideTemplateManifest,
} from "@ipab/slides-spec";

export const DECK_PLAN_SENTINEL = "DECK_PLAN_SENTINEL_DO_NOT_RENDER";
export const SECTION_PLAN_SENTINEL = "SECTION_PLAN_SENTINEL_DO_NOT_RENDER";
export const SLIDE_PLAN_SENTINEL = "SLIDE_PLAN_SENTINEL_DO_NOT_RENDER";

export const HERO_TEMPLATE_MANIFEST: SlideTemplateManifest = {
  version: 1,
  id: "title-hero",
  title: "Title Hero",
  description: "Opening title slide with optional logo asset.",
  whenToUse: "Use for the cover slide or major section dividers.",
  runtime: { react: "^19.0.0" },
  implementation: {
    entry: "index.mjs",
    styles: ["style.css"],
  },
  schema: {
    type: "object",
    required: ["headline"],
    additionalProperties: false,
    properties: {
      headline: { type: "string", minLength: 1 },
      subtitle: { type: "string" },
      logo: { type: "string" },
    },
  },
  example: {
    headline: "Welcome to IPAB Slides",
    subtitle: "Self-contained presentations",
  },
};

export const HERO_TEMPLATE_SOURCE = `
export default function createTemplate({ React }) {
  return function TitleHero({ data, resolveAsset, meta }) {
    const children = [
      React.createElement("h1", { key: "h1", className: "hero-title" }, data.headline),
    ];
    if (data.subtitle) {
      children.push(React.createElement("p", { key: "sub", className: "hero-sub" }, data.subtitle));
    }
    if (data.logo) {
      children.push(
        React.createElement("img", {
          key: "logo",
          className: "hero-logo",
          src: resolveAsset(data.logo),
          alt: meta.deckTitle,
        }),
      );
    }
    return React.createElement("div", { className: "hero-slide" }, children);
  };
}
`;

export const HERO_TEMPLATE_CSS = `.hero-slide { padding: 48px; } .hero-title { font-size: 64px; }`;

export const BULLETS_TEMPLATE_MANIFEST: SlideTemplateManifest = {
  version: 1,
  id: "bullet-list",
  title: "Bullet List",
  description: "Heading with a concise list of key points.",
  whenToUse: "Use for structured takeaways and agendas.",
  runtime: { react: "^19.0.0" },
  implementation: {
    entry: "index.mjs",
  },
  schema: {
    type: "object",
    required: ["heading", "items"],
    additionalProperties: false,
    properties: {
      heading: { type: "string", minLength: 1 },
      items: {
        type: "array",
        minItems: 1,
        items: { type: "string", minLength: 1 },
      },
    },
  },
  example: {
    heading: "Agenda",
    items: ["Architecture", "Demo"],
  },
};

export const BULLETS_TEMPLATE_SOURCE = `
export default function createTemplate({ React }) {
  return function BulletList({ data }) {
    return React.createElement(
      "div",
      { className: "bullets-slide" },
      React.createElement("h2", null, data.heading),
      React.createElement(
        "ul",
        null,
        data.items.map((item, idx) => React.createElement("li", { key: idx }, item)),
      ),
    );
  };
}
`;

export const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>`;

export function createSampleDeck(): SlideDeckDocument {
  return {
    version: SLIDE_DECK_PROTOCOL_VERSION,
    title: "Quarterly Architecture Review",
    description: "Q4 engineering overview",
    plan: `Overall arc: ${DECK_PLAN_SENTINEL}`,
    theme: {
      primary: "#38bdf8",
      bg: "#0f172a",
    },
    reveal: {
      transition: "fade",
      controls: true,
      progress: true,
      slideNumber: true,
      width: 1280,
      height: 720,
    },
    sections: [
      {
        id: "sec-intro",
        title: "Introduction",
        description: "Context and agenda",
        plan: `Opening plan: ${SECTION_PLAN_SENTINEL}`,
        slides: [
          {
            id: "cover",
            template: "title-hero",
            notes: "Welcome everyone to the review.",
            plan: `Cover plan: ${SLIDE_PLAN_SENTINEL}`,
            data: {
              headline: "Quarterly Architecture Review",
              subtitle: "Self-contained HTML slides",
              logo: "./assets/logo.svg",
            },
          },
          {
            id: "agenda",
            template: "bullet-list",
            data: {
              heading: "Agenda",
              items: ["Format design", "MCP collaboration", "Offline export"],
            },
          },
        ],
      },
      {
        id: "sec-deep-dive",
        title: "Deep Dive",
        description: "Upcoming technical details",
        plan: "Draft architecture deep dive",
        slides: [],
      },
    ],
  };
}

export function createOutlineOnlyDeck(): SlideDeckDocument {
  return {
    version: SLIDE_DECK_PROTOCOL_VERSION,
    title: "Planned Architecture Talk",
    plan: DECK_PLAN_SENTINEL,
    sections: [
      {
        id: "sec-opening",
        title: "Opening",
        description: "Framing the problem",
        plan: SECTION_PLAN_SENTINEL,
        slides: [],
      },
      {
        id: "sec-roadmap",
        title: "Roadmap",
        plan: "Cover next two quarters",
        slides: [],
      },
    ],
  };
}

export function createEmptySectionsDeck(): SlideDeckDocument {
  return {
    version: SLIDE_DECK_PROTOCOL_VERSION,
    title: "Blank Outline",
    plan: "Empty deck plan",
    sections: [],
  };
}

export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export function createSampleFiles(
  deck: SlideDeckDocument = createSampleDeck(),
): Record<string, Uint8Array> {
  const enc = new TextEncoder();
  return {
    "deck.yaml": enc.encode(stringifySlideDeck(deck)),
    "templates/title-hero/template.yaml": enc.encode(
      stringifySlideTemplate(HERO_TEMPLATE_MANIFEST),
    ),
    "templates/title-hero/index.mjs": enc.encode(HERO_TEMPLATE_SOURCE),
    "templates/title-hero/style.css": enc.encode(HERO_TEMPLATE_CSS),
    "templates/bullet-list/template.yaml": enc.encode(
      stringifySlideTemplate(BULLETS_TEMPLATE_MANIFEST),
    ),
    "templates/bullet-list/index.mjs": enc.encode(BULLETS_TEMPLATE_SOURCE),
    "assets/logo.svg": enc.encode(SAMPLE_SVG),
  };
}

export async function createMemoryBundle(
  files: Record<string, Uint8Array> = createSampleFiles(),
  cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
): Promise<OpenBundleReader> {
  const encoded = await encodeSchema(slideDeckType);
  return {
    cid,
    typeCid: encoded.cid.toString(),
    type: structuredClone(slideDeckType),
    manifest: {
      title: "Sample Deck Bundle",
      description: "Sample slide deck bundle for unit tests",
      entry: "deck.yaml",
      type: ".bundle-type.yaml",
    },
    files: Object.keys(files).sort(),
    readFile(path: string) {
      const content = files[path];
      if (!content) {
        return Promise.reject(new Error(`Missing file: ${path}`));
      }
      return Promise.resolve(bytesStream(content));
    },
  };
}

export function createMemoryStorage(
  initialFiles: Record<string, Uint8Array> = createSampleFiles(),
): {
  readonly storage: OpenStorage;
  readonly bundleCid: string;
  readonly checkpoints: {
    readonly bundleCid: string;
    readonly revision: number;
  }[];
  readonly submitted: string[];
  readonly savedFiles: Map<string, Record<string, Uint8Array>>;
} {
  const baseCid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const bundles = new Map<string, Record<string, Uint8Array>>([
    [baseCid, { ...initialFiles }],
  ]);
  const checkpoints: {
    readonly bundleCid: string;
    readonly revision: number;
  }[] = [];
  const submitted: string[] = [];
  let counter = 0;

  const storage: OpenStorage = {
    async open(bundleCid) {
      const files = bundles.get(bundleCid);
      if (!files) throw new Error(`Unknown bundle CID: ${bundleCid}`);
      return createMemoryBundle(files, bundleCid);
    },
    save({ baseCid: parentCid, files }) {
      const parent = bundles.get(parentCid);
      if (!parent) throw new Error(`Unknown base CID: ${parentCid}`);
      counter += 1;
      const nextCid = `bafybeisaved${String(counter).padStart(48, "a")}`;
      bundles.set(nextCid, { ...parent, ...files });
      return Promise.resolve(nextCid);
    },
    checkpoint(bundleCid, { revision }) {
      checkpoints.push({ bundleCid, revision });
      return Promise.resolve();
    },
    submit(bundleCid) {
      submitted.push(bundleCid);
      return Promise.resolve();
    },
  };

  return {
    storage,
    bundleCid: baseCid,
    checkpoints,
    submitted,
    savedFiles: bundles,
  };
}
