import type { SlideTemplateProps } from "@ipab/slides-spec";

export interface CoverSlideData {
  readonly eyebrow?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly meta?: readonly string[];
}

export default function CoverSlide({
  data,
  meta,
}: SlideTemplateProps<CoverSlideData>) {
  return (
    <div className="ipab-tpl-cover">
      <div className="ipab-tpl-cover__accent-bar" aria-hidden="true" />
      <div className="ipab-tpl-cover__body">
        {data.eyebrow !== undefined ? (
          <p className="ipab-tpl-cover__eyebrow">{data.eyebrow}</p>
        ) : null}
        <h1 className="ipab-tpl-cover__title">{data.title}</h1>
        {data.subtitle !== undefined ? (
          <p className="ipab-tpl-cover__subtitle">{data.subtitle}</p>
        ) : null}
      </div>
      <footer className="ipab-tpl-cover__footer">
        {data.meta !== undefined && data.meta.length > 0 ? (
          <ul className="ipab-tpl-cover__meta">
            {data.meta.map((entry, index) => (
              <li
                key={`${index}-${entry}`}
                className="ipab-tpl-cover__meta-item"
              >
                {entry}
              </li>
            ))}
          </ul>
        ) : (
          <span className="ipab-tpl-cover__deck-title">{meta.deckTitle}</span>
        )}
        <span className="ipab-tpl-cover__counter">
          {String(meta.slideIndex + 1).padStart(2, "0")} /{" "}
          {String(meta.slideCount).padStart(2, "0")}
        </span>
      </footer>
    </div>
  );
}
