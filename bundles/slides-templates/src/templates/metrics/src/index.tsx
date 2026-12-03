import type { SlideTemplateProps } from "@ipab/slides-spec";

export interface MetricCardData {
  readonly label: string;
  readonly value: string;
  readonly delta?: string;
  readonly note?: string;
}

export interface MetricsSlideData {
  readonly heading: string;
  readonly subtitle?: string;
  readonly metrics: readonly MetricCardData[];
}

export default function MetricsSlide({
  data,
  meta,
}: SlideTemplateProps<MetricsSlideData>) {
  return (
    <div className="ipab-tpl-metrics">
      <header className="ipab-tpl-metrics__header">
        <div className="ipab-tpl-metrics__title-row">
          <h2 className="ipab-tpl-metrics__heading">{data.heading}</h2>
          <span className="ipab-tpl-metrics__counter">
            {String(meta.slideIndex + 1).padStart(2, "0")} /{" "}
            {String(meta.slideCount).padStart(2, "0")}
          </span>
        </div>
        {data.subtitle !== undefined ? (
          <p className="ipab-tpl-metrics__subtitle">{data.subtitle}</p>
        ) : null}
      </header>

      <div className="ipab-tpl-metrics__grid">
        {data.metrics.map((metric, index) => (
          <article
            key={`${index}-${metric.label}`}
            className="ipab-tpl-metrics__card"
          >
            <div className="ipab-tpl-metrics__card-top">
              <span className="ipab-tpl-metrics__label">{metric.label}</span>
              {metric.delta !== undefined ? (
                <span className="ipab-tpl-metrics__delta">{metric.delta}</span>
              ) : null}
            </div>
            <div className="ipab-tpl-metrics__value">{metric.value}</div>
            {metric.note !== undefined ? (
              <p className="ipab-tpl-metrics__note">{metric.note}</p>
            ) : null}
          </article>
        ))}
      </div>
    </div>
  );
}
