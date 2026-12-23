import { useEffect, useState } from "react";
import { Icon } from "@blueprintjs/core";

interface Contributor { id: string; name: string; domain: string; source: string | null; severity: number; points: number }
interface CountryRisk {
  iso3: string; score: number; band: string; change24h: number; event_count: number; top: Contributor[];
}
interface Brief { text: string; citations: { ref: string; id: string; name: string; source: string | null }[] }

interface Props { onSelect: (id: string) => void }

const BAND_COLOR: Record<string, string> = {
  low: "#5c7080", guarded: "#2d8fd5", elevated: "#d9a21b", high: "#e0702b", severe: "#d13f3f",
};

// Country risk index: ranked countries, each expandable to the events behind
// its score and a brief whose sentences cite those events.
export function RiskPanel({ onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<CountryRisk[]>([]);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [briefs, setBriefs] = useState<Record<string, Brief | "none" | "loading">>({});

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = () =>
      fetch("/api/risk?limit=40")
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((d: CountryRisk[]) => { if (alive) { setRows(d); setFailed(false); } })
        .catch(() => { if (alive) setFailed(true); });
    load();
    const t = window.setInterval(load, 300_000);
    return () => { alive = false; window.clearInterval(t); };
  }, [open]);

  const loadBrief = (iso3: string) => {
    setBriefs((b) => ({ ...b, [iso3]: "loading" }));
    fetch(`/api/brief/${iso3}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: Brief | null) => setBriefs((b) => ({ ...b, [iso3]: d ?? "none" })))
      .catch(() => setBriefs((b) => ({ ...b, [iso3]: "none" })));
  };

  return (
    <div className="mer-risk">
      <button className="mer-risk-btn" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <Icon icon="globe" size={12} /> COUNTRY RISK
      </button>
      {open && (
        <div className="mer-risk-panel">
          <div className="mer-risk-note">
            Hazardous activity seen by Meridian's feeds, 0 to 100. Not a forecast. No score means no coverage, not safety. Countries with denser feeds read higher. The signed number is the 24-hour change.
          </div>
          {failed && <div className="mer-risk-note">Risk data unavailable.</div>}
          {rows.map((r) => (
            <div key={r.iso3} className="mer-risk-row">
              <button className="mer-risk-head" onClick={() => setExpanded(expanded === r.iso3 ? null : r.iso3)}>
                <span className="mer-risk-iso">{r.iso3}</span>
                <span className="mer-risk-bar"><i style={{ width: `${r.score}%`, background: BAND_COLOR[r.band] }} /></span>
                <span className="mer-risk-score">{r.score}</span>
                <span className="mer-risk-delta">{r.change24h > 0 ? `+${r.change24h}` : r.change24h}</span>
              </button>
              {expanded === r.iso3 && (
                <div className="mer-risk-detail">
                  <div className="mer-risk-band" style={{ color: BAND_COLOR[r.band] }}>
                    {r.band.toUpperCase()} · {r.event_count} events
                  </div>
                  {r.top.map((t) => (
                    <button key={t.id} className="mer-risk-event" onClick={() => onSelect(t.id)}>
                      {t.name} <small>{t.domain} · {t.source ?? "unknown"}</small>
                    </button>
                  ))}
                  {briefs[r.iso3] === undefined && (
                    <button className="mer-risk-brief" onClick={() => loadBrief(r.iso3)}>Write cited brief</button>
                  )}
                  {briefs[r.iso3] === "loading" && <div className="mer-risk-note">Writing...</div>}
                  {briefs[r.iso3] === "none" && <div className="mer-risk-note">No grounded brief available.</div>}
                  {typeof briefs[r.iso3] === "object" && (
                    <div className="mer-risk-text">
                      {(briefs[r.iso3] as Brief).text}
                      <div>
                        {(briefs[r.iso3] as Brief).citations.map((c) => (
                          <button key={c.ref} className="mer-risk-cite" onClick={() => onSelect(c.id)}>
                            {c.ref}: {c.name}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
