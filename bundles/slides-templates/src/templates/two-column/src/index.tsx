import type { SlideTemplateProps } from "@ipab/slides-spec";

export interface TwoColumnLeftData {
  readonly title: string;
  readonly body?: string;
  readonly points?: readonly string[];
}

export interface TwoColumnImageData {
  readonly src: string;
  readonly alt: string;
  readonly caption?: string;
}

export interface TwoColumnRightData {
  readonly title?: string;
  readonly body?: string;
  readonly points?: readonly string[];
  readonly image?: TwoColumnImageData;
}

export interface TwoColumnSlideData {
  readonly heading: string;
  readonly left: TwoColumnLeftData;
  readonly right: TwoColumnRightData;
}

export default function TwoColumnSlide({
  data,
  resolveAsset,
  meta,
}: SlideTemplateProps<TwoColumnSlideData>) {
  return (
    <div className="ipab-tpl-two-column">
      <header className="ipab-tpl-two-column__header">
        <h2 className="ipab-tpl-two-column__heading">{data.heading}</h2>
        <span className="ipab-tpl-two-column__counter">
          {String(meta.slideIndex + 1).padStart(2, "0")} /{" "}
          {String(meta.slideCount).padStart(2, "0")}
        </span>
      </header>

      <div className="ipab-tpl-two-column__grid">
        <section className="ipab-tpl-two-column__panel">
          <h3 className="ipab-tpl-two-column__panel-title">
            {data.left.title}
          </h3>
          {data.left.body !== undefined ? (
            <p className="ipab-tpl-two-column__body">{data.left.body}</p>
          ) : null}
          {data.left.points !== undefined && data.left.points.length > 0 ? (
            <ul className="ipab-tpl-two-column__points">
              {data.left.points.map((point, index) => (
                <li
                  key={`${index}-${point}`}
                  className="ipab-tpl-two-column__point"
                >
                  {point}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section className="ipab-tpl-two-column__panel ipab-tpl-two-column__panel--right">
          {data.right.title !== undefined ? (
            <h3 className="ipab-tpl-two-column__panel-title">
              {data.right.title}
            </h3>
          ) : null}
          {data.right.body !== undefined ? (
            <p className="ipab-tpl-two-column__body">{data.right.body}</p>
          ) : null}
          {data.right.points !== undefined && data.right.points.length > 0 ? (
            <ul className="ipab-tpl-two-column__points">
              {data.right.points.map((point, index) => (
                <li
                  key={`${index}-${point}`}
                  className="ipab-tpl-two-column__point"
                >
                  {point}
                </li>
              ))}
            </ul>
          ) : null}
          {data.right.image !== undefined ? (
            <figure className="ipab-tpl-two-column__figure">
              <img
                className="ipab-tpl-two-column__image"
                src={resolveAsset(data.right.image.src)}
                alt={data.right.image.alt}
              />
              {data.right.image.caption !== undefined ? (
                <figcaption className="ipab-tpl-two-column__caption">
                  {data.right.image.caption}
                </figcaption>
              ) : null}
            </figure>
          ) : null}
        </section>
      </div>
    </div>
  );
}
