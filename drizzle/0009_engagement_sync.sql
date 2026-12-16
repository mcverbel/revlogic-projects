ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "external_source" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "external_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "tasks_external_link" ON "tasks" USING btree ("engagement_id","external_source","external_id") WHERE external_source is not null and external_id is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_eng_updated" ON "tasks" USING btree ("engagement_id","updated_at");--> statement-breakpoint
CREATE OR REPLACE FUNCTION tasks_touch_updated_at() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at
     AND (to_jsonb(NEW) - 'sort_order' - 'updated_at') = (to_jsonb(OLD) - 'sort_order' - 'updated_at') THEN
    RETURN NEW;
  END IF;
  NEW.updated_at := date_trunc('milliseconds', clock_timestamp());
  RETURN NEW;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS tasks_touch_updated_at ON "tasks";--> statement-breakpoint
CREATE TRIGGER tasks_touch_updated_at BEFORE INSERT OR UPDATE ON "tasks" FOR EACH ROW EXECUTE FUNCTION tasks_touch_updated_at();--> statement-breakpoint
CREATE OR REPLACE FUNCTION task_assignees_touch_task() RETURNS trigger AS $$
BEGIN
  UPDATE "tasks" SET updated_at = clock_timestamp() WHERE id = COALESCE(NEW.task_id, OLD.task_id);
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS task_assignees_touch_task ON "task_assignees";--> statement-breakpoint
CREATE TRIGGER task_assignees_touch_task AFTER INSERT OR DELETE ON "task_assignees" FOR EACH ROW EXECUTE FUNCTION task_assignees_touch_task();
