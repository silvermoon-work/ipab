import type { SlideTemplateProps } from "@ipab/slides-spec";

export interface BulletPointItem {
  readonly title: string;
  readonly detail?: string;
}

export interface BulletsSlideData {
  readonly heading: string;
  readonly lead?: string;
  readonly items: readonly BulletPointItem[];
  readonly footnote?: string;
}

export default function BulletsSlide({
  data,
  meta,
}: SlideTemplateProps<BulletsSlideData>) {
  return (
    <div className="ipab-tpl-bullets">
      <header className="ipab-tpl-bullets__header">
        <div className="ipab-tpl-bullets__title-row">
          <h2 className="ipab-tpl-bullets__heading">{data.heading}</h2>
          <span className="ipab-tpl-bullets__counter">
            {String(meta.slideIndex + 1).padStart(2, "0")} /{" "}
            {String(meta.slideCount).padStart(2, "0")}
          </span>
        </div>
        {data.lead !== undefined ? (
          <p className="ipab-tpl-bullets__lead">{data.lead}</p>
        ) : null}
      </header>

      <ol className="ipab-tpl-bullets__list">
        {data.items.map((item, index) => (
          <li key={`${index}-${item.title}`} className="ipab-tpl-bullets__item">
            <span className="ipab-tpl-bullets__index" aria-hidden="true">
              {String(index + 1).padStart(2, "0")}
            </span>
            <div className="ipab-tpl-bullets__content">
              <h3 className="ipab-tpl-bullets__item-title">{item.title}</h3>
              {item.detail !== undefined ? (
                <p className="ipab-tpl-bullets__item-detail">{item.detail}</p>
              ) : null}
            </div>
          </li>
        ))}
      </ol>

      {data.footnote !== undefined ? (
        <footer className="ipab-tpl-bullets__footnote">{data.footnote}</footer>
      ) : null}
    </div>
  );
}
