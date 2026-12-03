import type { SlideTemplateProps } from "@ipab/slides-spec";

export interface QuoteSlideData {
  readonly quote: string;
  readonly attribution: string;
  readonly role?: string;
  readonly context?: string;
}

export default function QuoteSlide({
  data,
  meta,
}: SlideTemplateProps<QuoteSlideData>) {
  return (
    <div className="ipab-tpl-quote">
      <div className="ipab-tpl-quote__top">
        {data.context !== undefined ? (
          <span className="ipab-tpl-quote__context">{data.context}</span>
        ) : (
          <span className="ipab-tpl-quote__context">{meta.deckTitle}</span>
        )}
        <span className="ipab-tpl-quote__counter">
          {String(meta.slideIndex + 1).padStart(2, "0")} /{" "}
          {String(meta.slideCount).padStart(2, "0")}
        </span>
      </div>

      <figure className="ipab-tpl-quote__figure">
        <span className="ipab-tpl-quote__mark" aria-hidden="true">
          &ldquo;
        </span>
        <blockquote className="ipab-tpl-quote__blockquote">
          {data.quote}
        </blockquote>
        <figcaption className="ipab-tpl-quote__figcaption">
          <span className="ipab-tpl-quote__attribution">
            {data.attribution}
          </span>
          {data.role !== undefined ? (
            <span className="ipab-tpl-quote__role">{data.role}</span>
          ) : null}
        </figcaption>
      </figure>
    </div>
  );
}
