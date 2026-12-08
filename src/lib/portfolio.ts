// Portfolio: every engagement and partner project with the same columns. Progress comes from milestones
// and the prep work under them (a milestone's subtasks), so a 104-task project and an 8-task one read the same way.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import { clients, engagements, tasks, users } from "@/db/schema";
import { categoryOf, DEAL_STAGES, DELIVERY_STAGES, journeyLabel } from "@/lib/constants";

export type Readiness = "done" | "on_pace" | "watch" | "at_risk" | "no_date" | "no_prep";
export type PortfolioMilestone = { id: string; title: string; due: string | null; done: number; total: number; overduePrep: number; readiness: Readiness };
export type PortfolioRow = {
  id: string; slug: string; client: string; name: string; partner: boolean; stage: string; stageGroup: "deal" | "delivery" | "partner"; health: string | null;
  lead: { id: string; name: string } | null;
  overall: { done: number; total: number } | null; milestones: PortfolioMilestone[]; atRisk: number; undated: number;
};

const DAY = 86_400_000;
const daysUntil = (iso: string, today: string) => Math.round((Date.parse(iso) - Date.parse(today)) / DAY);

/** At risk: due within 14 days and under half ready, prep overdue, or the milestone itself late. Watch: due within 30 days and under half ready. */
export function readinessOf(m: { due: string | null; done: number; total: number; overduePrep: number; complete: boolean }, today: string): Readiness {
  if (m.complete) return "done";
  if (m.overduePrep > 0) return "at_risk";
  if (m.due && daysUntil(m.due, today) < 0) return "at_risk";
  // Without prep under it, there's nothing to measure readiness against.
  if (m.total === 0) return "no_prep";
  if (!m.due) return "no_date";
  const left = daysUntil(m.due, today);
  const ready = m.total ? m.done / m.total : 0;
  if (left < 0) return "at_risk";
  if (left <= 14 && ready < 0.5) return "at_risk";
  if (left <= 30 && ready < 0.5) return "watch";
  return "on_pace";
}

export async function loadPortfolio(today = new Date().toISOString().slice(0, 10)): Promise<PortfolioRow[]> {
  const rows = await db.select({ e: engagements, c: clients }).from(engagements)
    .innerJoin(clients, eq(clients.id, engagements.clientId)).where(isNull(engagements.archivedAt));
  const projects = rows.filter((r) => categoryOf(r.e.category).section !== "creative");
  if (!projects.length) return [];
  const leadIds = [...new Set(projects.map((p) => p.e.leadUserId).filter(Boolean))] as string[];
  const leads = leadIds.length ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, leadIds)) : [];
  const all = await db.select({ id: tasks.id, engagementId: tasks.engagementId, title: tasks.title, status: tasks.status, dueDate: tasks.dueDate, isMilestone: tasks.isMilestone, parentTaskId: tasks.parentTaskId })
    .from(tasks).where(inArray(tasks.engagementId, projects.map((p) => p.e.id)));

  const out = projects.map(({ e, c }) => {
    const ts = all.filter((t) => t.engagementId === e.id);
    // A milestone's work = tasks due after the previous milestone date and up to its own date, plus anything
    // placed under it as a subtask. Milestones on the same date share the same window. Undated tasks don't count.
    const work = ts.filter((t) => !t.isMilestone);
    const dates = [...new Set(ts.filter((t) => t.isMilestone && t.dueDate).map((t) => t.dueDate!))].sort();
    const milestones = ts.filter((t) => t.isMilestone).map((m) => {
      const prev = m.dueDate ? dates.filter((d) => d < m.dueDate!).at(-1) ?? null : null;
      const inWindow = m.dueDate ? work.filter((t) => t.dueDate && t.dueDate <= m.dueDate! && (!prev || t.dueDate > prev)) : [];
      const prep = [...new Map([...inWindow, ...work.filter((t) => t.parentTaskId === m.id)].map((t) => [t.id, t])).values()];
      const done = prep.filter((t) => t.status === "done").length;
      const overduePrep = prep.filter((t) => t.status !== "done" && t.dueDate && t.dueDate < today).length;
      return { id: m.id, title: m.title, due: m.dueDate, done, total: prep.length, overduePrep, prepIds: prep.map((t) => t.id),
        readiness: readinessOf({ due: m.dueDate, done, total: prep.length, overduePrep, complete: m.status === "done" }, today) };
    });
    // Open milestones first, soonest date first; finished ones last.
    milestones.sort((a, b) => Number(a.readiness === "done") - Number(b.readiness === "done") || (a.due ?? "9999").localeCompare(b.due ?? "9999"));
    // Overall counts each task once, even if two milestones share it.
    const counted = [...new Set(milestones.flatMap((m) => m.prepIds))].map((id) => work.find((t) => t.id === id)!);
    const total = counted.length;
    const partner = categoryOf(e.category).section === "partner";
    const stageId = e.journeyStage as string;
    const stage = partner ? "Partner"
      : DEAL_STAGES.some((s) => s.id === stageId && s.id !== "closed_won") ? `Deal · ${journeyLabel(stageId).split(" - ")[0]}`
      : DELIVERY_STAGES.find((s) => s.id === stageId)?.short ?? journeyLabel(stageId);
    const stageGroup = partner ? "partner" as const : DELIVERY_STAGES.some((s) => s.id === stageId) ? "delivery" as const : "deal" as const;
    return {
      id: e.id, slug: e.slug, client: c.name, name: e.name, partner, stage, stageGroup, health: e.health,
      lead: leads.find((l) => l.id === e.leadUserId) ?? null,
      overall: total ? { done: counted.filter((t) => t.status === "done").length, total } : null,
      milestones: milestones.map(({ prepIds: _ids, ...m }) => m), atRisk: milestones.filter((m) => m.readiness === "at_risk").length, // eslint-disable-line @typescript-eslint/no-unused-vars
      undated: work.filter((t) => t.status !== "done" && !t.dueDate).length,
    } satisfies PortfolioRow;
  });
  // Most at-risk milestones first, then the project with the nearest open milestone.
  const nextDue = (r: PortfolioRow) => r.milestones.find((m) => m.readiness !== "done" && m.due)?.due ?? "9999";
  return out.sort((a, b) => b.atRisk - a.atRisk || nextDue(a).localeCompare(nextDue(b)) || a.client.localeCompare(b.client));
}

export type PortfolioFilters = { type?: string; stage?: string; ready?: string; lead?: string; sort?: string };

/** Readiness filter matches a project when any of its open milestones has that readiness; "none" = nothing to measure yet. */
export function filterPortfolio(rows: PortfolioRow[], f: PortfolioFilters) {
  const out = rows.filter((r) => {
    if (f.type === "engagement" && r.partner) return false;
    if (f.type === "partner" && !r.partner) return false;
    if ((f.stage === "deal" || f.stage === "delivery") && r.stageGroup !== f.stage) return false;
    if (f.lead && r.lead?.id !== f.lead) return false;
    if (f.ready === "none") return !r.overall;
    if (f.ready && f.ready !== "all") return r.milestones.some((m) => m.readiness === f.ready);
    return true;
  });
  const nextDue = (r: PortfolioRow) => r.milestones.find((m) => m.readiness !== "done" && m.due)?.due ?? "9999";
  if (f.sort === "next") out.sort((a, b) => nextDue(a).localeCompare(nextDue(b)) || a.client.localeCompare(b.client));
  if (f.sort === "name") out.sort((a, b) => a.client.localeCompare(b.client) || a.name.localeCompare(b.name));
  return out;
}
