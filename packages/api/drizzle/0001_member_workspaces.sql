-- Sandboxes are now allocated per member draft. The key becomes a workspace
-- id (`<projectId>.<userId>`); rows that existed before keep their project id
-- as workspace id and are cleaned up when a member first opens the project.
ALTER TABLE "project_sandboxes" ADD COLUMN "workspace_id" text;--> statement-breakpoint
UPDATE "project_sandboxes" SET "workspace_id" = "project_id";--> statement-breakpoint
ALTER TABLE "project_sandboxes" DROP CONSTRAINT "project_sandboxes_pkey";--> statement-breakpoint
ALTER TABLE "project_sandboxes" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "project_sandboxes" ADD PRIMARY KEY ("workspace_id");--> statement-breakpoint
CREATE INDEX "project_sandboxes_project_idx" ON "project_sandboxes" USING btree ("project_id");
