// Small, additive schema changes the app applies itself when it starts, so a deploy works even if
// `npm run db:migrate` wasn't run. Every statement is safe to repeat. Same SQL as drizzle/0008 and 0009.
import { sql } from "drizzle-orm";
import { db } from "@/db";

const STATEMENTS = [
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "is_content" boolean DEFAULT false NOT NULL`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "content_format" text`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "parent_task_id" uuid REFERENCES "public"."tasks"("id") ON DELETE cascade`,
  `CREATE INDEX IF NOT EXISTS "tasks_parent" ON "tasks" ("parent_task_id")`,
  // drizzle/0009: links to outside trackers, and an updated_at that every change moves forward
  // (a trigger, so no code path can skip it; assignee changes count as changes to the task).
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "external_source" text;`,
  `ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "external_id" text;`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "tasks_external_link" ON "tasks" USING btree ("engagement_id","external_source","external_id") WHERE external_source is not null and external_id is not null;`,
  `CREATE INDEX IF NOT EXISTS "tasks_eng_updated" ON "tasks" USING btree ("engagement_id","updated_at");`,
  `CREATE OR REPLACE FUNCTION tasks_touch_updated_at() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at
     AND (to_jsonb(NEW) - 'sort_order' - 'updated_at') = (to_jsonb(OLD) - 'sort_order' - 'updated_at') THEN
    RETURN NEW;
  END IF;
  NEW.updated_at := date_trunc('milliseconds', clock_timestamp());
  RETURN NEW;
END $$ LANGUAGE plpgsql;`,
  `DROP TRIGGER IF EXISTS tasks_touch_updated_at ON "tasks";`,
  `CREATE TRIGGER tasks_touch_updated_at BEFORE INSERT OR UPDATE ON "tasks" FOR EACH ROW EXECUTE FUNCTION tasks_touch_updated_at();`,
  `CREATE OR REPLACE FUNCTION task_assignees_touch_task() RETURNS trigger AS $$
BEGIN
  UPDATE "tasks" SET updated_at = clock_timestamp() WHERE id = COALESCE(NEW.task_id, OLD.task_id);
  RETURN NULL;
END $$ LANGUAGE plpgsql;`,
  `DROP TRIGGER IF EXISTS task_assignees_touch_task ON "task_assignees";`,
  `CREATE TRIGGER task_assignees_touch_task AFTER INSERT OR DELETE ON "task_assignees" FOR EACH ROW EXECUTE FUNCTION task_assignees_touch_task();`,
];

export async function ensureSchema() {
  for (const s of STATEMENTS) await db.execute(sql.raw(s));
}
