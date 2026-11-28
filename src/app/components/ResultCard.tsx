// A result card: the same glance blocks VoiceOS shows in its notch, drawn
// here so the answer is visible on the part's own screen too.

import { useEffect } from "react";
import type { GlanceBlock } from "../../core/types";
import type { IconName } from "../icons";
import { Icon, isIconName } from "../icons";
import { closeCard, pinCard, useApp } from "../store";

const DISMISS_MS = 9000;

type Tone = "ok" | "bad" | "warn" | "info" | "plain";

function tone(raw: unknown): Tone {
  const t = typeof raw === "string" ? raw.toLowerCase() : "";
  if (/good|ok|success|positive|green|up/.test(t)) return "ok";
  if (/bad|error|negative|danger|red|critical|down/.test(t)) return "bad";
  if (/warn|caution|amber|yellow|orange/.test(t)) return "warn";
  if (/info|blue|accent/.test(t)) return "info";
  return "plain";
}

const text = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

function list<T = Record<string, unknown>>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function iconFor(raw: unknown): IconName {
  const name = text(raw);
  if (name === "x") return "close";
  return isIconName(name) ? name : "sparkle";
}

function Block({ block }: { block: GlanceBlock }) {
  switch (block.type) {
    case "header":
      return (
        <div className="card-header">
          <span className="card-icon">
            <Icon name={iconFor(block.icon)} size={14} />
          </span>
          <span className="card-title">{text(block.title)}</span>
          {text(block.trailing) && <span className="card-trailing">{text(block.trailing)}</span>}
        </div>
      );
    case "stats":
      return (
        <div className="card-stats">
          {list(block.items).map((item, i) => (
            <div className="stat" key={i} data-tone={tone(item.tone)}>
              <span className="stat-value">{text(item.value)}</span>
              <span className="stat-label">
                {text(item.label)}
                {text(item.delta) && <em>{text(item.delta)}</em>}
              </span>
            </div>
          ))}
        </div>
      );
    case "keyValue":
      return (
        <dl className="card-pairs">
          {list<unknown[]>(block.pairs).map((pair, i) => (
            <div key={i}>
              <dt>{text(pair?.[0])}</dt>
              <dd>{text(pair?.[1])}</dd>
            </div>
          ))}
        </dl>
      );
    case "list":
      return (
        <div className="card-list">
          {text(block.header) && <div className="card-list-head">{text(block.header)}</div>}
          <ul>
            {list(block.rows).map((row, i) => {
              const badge = typeof row.badge === "object" && row.badge ? (row.badge as Record<string, unknown>) : { text: row.badge };
              return (
                <li key={i}>
                  {text(row.icon) && (
                    <span className="row-icon">
                      <Icon name={iconFor(row.icon)} size={14} />
                    </span>
                  )}
                  <span className="row-text">
                    <span className="row-title">{text(row.title)}</span>
                    {text(row.subtitle) && <span className="row-subtitle">{text(row.subtitle)}</span>}
                  </span>
                  {text(badge.text) && (
                    <span className="badge" data-tone={tone(badge.tone)}>
                      {text(badge.text)}
                    </span>
                  )}
                  {text(row.trailing) && <span className="row-trailing">{text(row.trailing)}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      );
    case "badges":
      return (
        <div className="card-badges">
          {list(block.items).map((item, i) => (
            <span className="badge" key={i} data-tone={tone(item.tone)}>
              {text(item.text)}
            </span>
          ))}
        </div>
      );
    default:
      return null;
  }
}

export function ResultCard() {
  const card = useApp((s) => s.card);
  const id = card?.id;
  const pinned = card?.pinned ?? false;

  useEffect(() => {
    if (id === undefined || pinned) return;
    const t = window.setTimeout(() => closeCard(id), DISMISS_MS);
    return () => window.clearTimeout(t);
  }, [id, pinned]);

  if (!card) return null;
  return (
    <section
      className="result-card"
      key={card.id}
      data-pinned={pinned}
      data-testid="result-card"
      aria-label="Result"
      title={pinned ? "Pinned" : "Click to keep this open"}
      onClick={() => {
        if (!pinned) pinCard(true);
      }}
    >
      {card.blocks.map((block, i) => (
        <Block key={i} block={block} />
      ))}
      <div className="card-foot">
        {pinned ? (
          <>
            <span className="card-pinned">
              <Icon name="pin" size={12} />
              Pinned
            </span>
            <button
              type="button"
              className="card-close"
              aria-label="Close card"
              onClick={(e) => {
                e.stopPropagation();
                closeCard(card.id);
              }}
            >
              <Icon name="close" size={12} />
            </button>
          </>
        ) : (
          <span className="card-timer" style={{ animationDuration: `${DISMISS_MS}ms` }} />
        )}
      </div>
    </section>
  );
}
