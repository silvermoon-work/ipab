import BulletsSlide from "./templates/bullets/src/index.js";
import CoverSlide from "./templates/cover/src/index.js";
import MetricsSlide from "./templates/metrics/src/index.js";
import QuoteSlide from "./templates/quote/src/index.js";
import TwoColumnSlide from "./templates/two-column/src/index.js";

export const STARTER_TEMPLATE_IDS = [
  "cover",
  "bullets",
  "two-column",
  "metrics",
  "quote",
] as const;

export type StarterTemplateId = (typeof STARTER_TEMPLATE_IDS)[number];

export { BulletsSlide, CoverSlide, MetricsSlide, QuoteSlide, TwoColumnSlide };

export type { CoverSlideData } from "./templates/cover/src/index.js";
export type {
  BulletPointItem,
  BulletsSlideData,
} from "./templates/bullets/src/index.js";
export type {
  TwoColumnImageData,
  TwoColumnLeftData,
  TwoColumnRightData,
  TwoColumnSlideData,
} from "./templates/two-column/src/index.js";
export type {
  MetricCardData,
  MetricsSlideData,
} from "./templates/metrics/src/index.js";
export type { QuoteSlideData } from "./templates/quote/src/index.js";
