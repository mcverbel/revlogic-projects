"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** Filters live in the address, so a filtered view (say, "At risk only") can be shared as a link. */
export function PortfolioFilters({ leads, shown, total }: { leads: { id: string; name: string }[]; shown: number; total: number }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const get = (k: string) => sp.get(k) ?? "";
  const set = (k: string, v: string) => {
    const q = new URLSearchParams(sp.toString());
    if (v && v !== "all") q.set(k, v); else q.delete(k);
    router.replace(q.size ? `${pathname}?${q}` : pathname, { scroll: false });
  };
  const type = get("type") || "all";
  const sel = "field min-h-10 py-0 text-[13px] w-auto";
  return (
    <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="Filters">
      <div className="seg" role="group" aria-label="Type">
        {([["all", "All"], ["engagement", "Engagements"], ["partner", "Partners"]] as const).map(([v, l]) => (
          <button key={v} type="button" aria-pressed={type === v} onClick={() => set("type", v)}>{l}</button>
        ))}
      </div>
      <select className={sel} aria-label="Stage" value={get("stage") || "all"} onChange={(e) => set("stage", e.target.value)}>
        <option value="all">Stage: Any</option><option value="deal">Deal</option><option value="delivery">Kickoff &amp; in delivery</option>
      </select>
      <select className={sel} aria-label="Readiness" value={get("ready") || "all"} onChange={(e) => set("ready", e.target.value)}>
        <option value="all">Readiness: Any</option><option value="at_risk">At risk</option><option value="watch">Watch</option><option value="on_pace">On pace</option><option value="none">Nothing to measure yet</option>
      </select>
      <select className={sel} aria-label="Lead" value={get("lead") || "all"} onChange={(e) => set("lead", e.target.value)}>
        <option value="all">Lead: Anyone</option>{leads.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
      </select>
      <select className={sel} aria-label="Sort" value={get("sort") || "attention"} onChange={(e) => set("sort", e.target.value === "attention" ? "" : e.target.value)}>
        <option value="attention">Sort: Needs attention first</option><option value="next">Sort: Next milestone date</option><option value="name">Sort: Name</option>
      </select>
      <span className="ml-auto text-[12.5px] text-ink-3" aria-live="polite">Showing {shown} of {total} project{total === 1 ? "" : "s"}</span>
    </div>
  );
}
