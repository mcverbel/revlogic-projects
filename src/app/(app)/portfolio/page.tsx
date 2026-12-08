import Link from "next/link";
import { requireUser } from "@/lib/session";
import { Suspense } from "react";
import { filterPortfolio, loadPortfolio, type PortfolioFilters as Filters, type PortfolioMilestone, type Readiness } from "@/lib/portfolio";
import { PortfolioFilters } from "@/components/portfolio-filters";
import { fmtDate } from "@/lib/format";
import { Empty } from "@/components/ui";

export const dynamic = "force-dynamic";

const TAG: Record<Readiness, { label: string; cls: string; bar: string }> = {
  done: { label: "Done", cls: "bg-mint-bg text-mint", bar: "#7fdcae" },
  on_pace: { label: "On pace", cls: "bg-mint-bg text-mint", bar: "#7fdcae" },
  watch: { label: "Watch", cls: "bg-[#43361f] text-[#f2c27b]", bar: "#f2c27b" },
  at_risk: { label: "At risk", cls: "bg-[#452326] text-[#ff8a80]", bar: "#ff8a80" },
  no_date: { label: "No date", cls: "bg-[#333635] text-ink-3", bar: "#7fdcae" },
  no_prep: { label: "Due", cls: "bg-[#333635] text-ink-3", bar: "#7fdcae" },
};
const HEALTH: Record<string, string> = { on_track: "On track", at_risk: "At risk", off_track: "Off track" };

function Milestone({ m }: { m: PortfolioMilestone }) {
  const t = TAG[m.readiness];
  const pct = m.total ? Math.round((m.done / m.total) * 100) : 0;
  const tag = m.readiness === "no_date" || m.readiness === "done" ? t.label
    : m.readiness === "no_prep" ? (m.due ? `Due ${fmtDate(m.due)}` : "No date")
    : `${t.label}${m.due ? ` · ${fmtDate(m.due)}` : ""}`;
  return (
    <div className="grid grid-cols-[minmax(180px,1fr)_100px_80px_150px] gap-3 items-center text-[13px]">
      <span className="flex items-center gap-2 min-w-0">
        <span aria-hidden className="w-2.5 h-2.5 rotate-45 shrink-0" style={{ background: m.readiness === "done" ? "#5cc995" : "#7fdcae" }} />
        <span className={`truncate ${m.readiness === "done" ? "text-ink-3 line-through" : ""}`} title={m.title}>{m.title}</span>
      </span>
      <span className="h-[7px] rounded bg-line overflow-hidden" aria-hidden><span className="block h-[7px]" style={{ width: `${pct}%`, background: t.bar }} /></span>
      <span className="text-ink-3 whitespace-nowrap">{m.total ? `${m.done} of ${m.total}` : m.due ? "no tasks due" : "—"}</span>
      <span className={`justify-self-start whitespace-nowrap text-[11.5px] font-semibold px-2 py-0.5 rounded-full ${t.cls}`}
        title={m.overduePrep ? `${m.overduePrep} prep task${m.overduePrep === 1 ? "" : "s"} overdue` : undefined}>{tag}</span>
    </div>
  );
}

export default async function PortfolioPage({ searchParams }: { searchParams: Promise<Filters> }) {
  await requireUser();
  const all = await loadPortfolio();
  const rows = filterPortfolio(all, await searchParams);
  const leads = [...new Map(all.filter((r) => r.lead).map((r) => [r.lead!.id, r.lead!])).values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <section className="flex flex-col gap-5 max-w-[1240px]">
      <div>
        <h1 className="m-0 text-[26px] font-semibold" style={{ fontFamily: "var(--font-display)" }}>Portfolio</h1>
        <p className="m-0 mt-1.5 text-ink-2 max-w-[820px]">A shared view of all our projects: where each one stands on its key milestones, how ready we are for what&apos;s coming up, and what needs attention.</p>
      </div>

      <Suspense><PortfolioFilters leads={leads} shown={rows.length} total={all.length} /></Suspense>

      {rows.length === 0 ? <div className="card"><Empty>{all.length ? "No projects match these filters." : "No active projects yet."}</Empty></div> : (
        <div className="card overflow-x-auto">
          <div className="min-w-[900px]">
            <div className="grid grid-cols-[minmax(200px,.7fr)_110px_minmax(520px,2fr)] gap-5 px-5 py-3 text-xs font-semibold text-ink-3 border-b border-line">
              <span>Project</span><span>Overall</span><span>Key milestones · work due before it · due date</span>
            </div>
            {rows.map((r) => {
              const shown = r.milestones.slice(0, 3);
              const more = r.milestones.slice(3);
              const pct = r.overall ? Math.round((r.overall.done / r.overall.total) * 100) : null;
              return (
                <div key={r.id} className="grid grid-cols-[minmax(200px,.7fr)_110px_minmax(520px,2fr)] gap-5 px-5 py-4 border-b border-line-2 last:border-0 items-start">
                  <div className="min-w-0">
                    <div className="font-semibold text-[15px] truncate">{r.client}</div>
                    <div className="text-[12.5px] text-ink-3 truncate">{r.name}</div>
                    <div className="text-[12px] text-ink-3 mt-0.5">{r.stage}{r.health ? ` · ${HEALTH[r.health] ?? r.health}` : ""}</div>
                    <div className="flex gap-2 mt-2.5">
                      <Link href={`/e/${r.slug}`} className="btn btn-primary no-underline min-h-8 px-3 text-[13px]">Project</Link>
                      <Link href={`/e/${r.slug}/people`} className="btn btn-ghost no-underline text-ink min-h-8 px-3 text-[13px]">Team</Link>
                    </div>
                  </div>
                  <div>
                    <div className={`text-[24px] font-semibold leading-tight ${pct === null ? "text-ink-3" : ""}`}>{pct === null ? "—" : `${pct}%`}</div>
                    <div className="text-[11.5px] text-ink-3">{r.overall ? `${r.overall.done} of ${r.overall.total} tasks done` : "no dated tasks yet"}</div>
                  </div>
                  <div className="flex flex-col gap-2 min-w-0">
                    {r.milestones.length === 0 && <span className="text-[13px] text-ink-3">No milestones on the Plan yet.</span>}
                    {r.undated > 0 && (
                      <Link href={`/e/${r.slug}/plan`} className="self-start text-[12px] no-underline text-[#f2c27b] bg-[#43361f] rounded-md px-2 py-0.5 hover:underline">
                        {r.undated} open task{r.undated === 1 ? " has" : "s have"} no due date, so {r.undated === 1 ? "it isn't" : "they aren't"} counted →
                      </Link>
                    )}
                    {shown.map((m) => <Milestone key={m.id} m={m} />)}
                    {more.length > 0 && (
                      <details className="group">
                        <summary className="text-xs text-ink-3 cursor-pointer hover:text-mint list-none">
                          <span className="group-open:hidden">+ {more.length} more milestone{more.length === 1 ? "" : "s"}</span><span className="hidden group-open:inline">Show fewer</span>
                        </summary>
                        <div className="flex flex-col gap-2 mt-2">{more.map((m) => <Milestone key={m.id} m={m} />)}</div>
                      </details>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      <p className="m-0 text-xs text-ink-3 max-w-[900px]">
        Each milestone counts the tasks due after the previous milestone and up to its own date. Overall is the share of those tasks that are done.
        At risk means a milestone is close and under half done, or work due before it is overdue. Tasks without a due date aren&apos;t counted.
      </p>
    </section>
  );
}
