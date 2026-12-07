import { useState } from "react";
import type { Sample } from "./types";
const time = (at: string) =>
  new Date(at).toLocaleTimeString("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
export function Chart({ samples }: { samples: Sample[] }) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 720,
    height = 170;
  const top = 12,
    bottom = 156;
  const values = samples
    .map((sample) => sample.latency)
    .filter((value): value is number => value !== null);
  const maximum = Math.max(50, ...values) * 1.1;
  const point = (index: number, value: number) => [
    samples.length > 1 ? (index / (samples.length - 1)) * width : width / 2,
    bottom - (value / maximum) * (bottom - top),
  ];
  const segments: number[][][] = [];
  let segment: number[][] = [];
  samples.forEach((sample, index) => {
    if (sample.latency === null) {
      if (segment.length) segments.push(segment);
      segment = [];
    } else segment.push(point(index, sample.latency));
  });
  if (segment.length) segments.push(segment);
  const picked = hover === null ? null : samples[hover];
  return (
    <div className="chart">
      <div className="chart-scale">
        <span>{Math.round(maximum)} мс</span>
        <span>{Math.round(maximum / 2)} мс</span>
        <span>0 мс</span>
      </div>
      <div className="plot" onMouseLeave={() => setHover(null)}>
        {picked && (
          <div className="chart-tooltip" role="status">
            <strong>
              {picked.latency === null
                ? "Неудачная проверка"
                : `${Math.round(picked.latency)} мс`}
            </strong>
            <span>
              {time(picked.at)} · {picked.target}
            </span>
          </div>
        )}
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`Задержка последних ${samples.length} проверок. Неудачных: ${samples.filter((item) => item.latency === null).length}.`}
          onMouseMove={(event) => {
            if (!samples.length) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            setHover(
              Math.max(
                0,
                Math.min(
                  samples.length - 1,
                  Math.round(
                    ((event.clientX - bounds.left) / bounds.width) *
                      (samples.length - 1),
                  ),
                ),
              ),
            );
          }}
        >
          <defs>
            <linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="var(--teal)" stopOpacity=".17" />
              <stop offset="1" stopColor="var(--teal)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[top, (top + bottom) / 2, bottom].map((y) => (
            <line
              key={y}
              x1="0"
              x2={width}
              y1={y}
              y2={y}
              className="grid-line"
            />
          ))}
          {segments.map((part, index) => (
            <g key={index}>
              <polygon
                points={`${part[0][0]},${bottom} ${part.map((item) => item.join(",")).join(" ")} ${part.at(-1)![0]},${bottom}`}
                fill="url(#chart-fill)"
              />
              <polyline
                points={part.map((item) => item.join(",")).join(" ")}
                fill="none"
                stroke="var(--teal)"
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
              {part.length === 1 && (
                <circle
                  cx={part[0][0]}
                  cy={part[0][1]}
                  r="3"
                  fill="var(--teal)"
                />
              )}
            </g>
          ))}
          {samples.map((sample, index) =>
            sample.latency === null ? (
              <line
                key={index}
                x1={point(index, 0)[0]}
                x2={point(index, 0)[0]}
                y1={bottom - 17}
                y2={bottom}
                stroke="var(--red)"
                strokeWidth="3"
                vectorEffect="non-scaling-stroke"
              />
            ) : null,
          )}
          {hover !== null && samples[hover] && (
            <line
              x1={point(hover, 0)[0]}
              x2={point(hover, 0)[0]}
              y1={top}
              y2={bottom}
              stroke="var(--muted)"
              strokeDasharray="3 4"
            />
          )}
        </svg>
        {!samples.length && (
          <div className="chart-empty">
            {<>График появится после первой проверки</>}
          </div>
        )}
        <div className="chart-times">
          <span>{samples.length ? time(samples[0].at) : "Начало"}</span>
          <span>{samples.length ? time(samples.at(-1)!.at) : "Сейчас"}</span>
        </div>
      </div>
    </div>
  );
}
