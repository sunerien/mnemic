CREATE TABLE IF NOT EXISTS "belief_deletions" (
	"belief_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"profile_dirty" boolean NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "retired_belief_versions" (
	"version_id" uuid PRIMARY KEY NOT NULL,
	"belief_id" uuid NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "belief_deletions" ADD CONSTRAINT "belief_deletions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "retired_belief_versions" ADD CONSTRAINT "retired_belief_versions_belief_id_belief_deletions_belief_id_fk" FOREIGN KEY ("belief_id") REFERENCES "public"."belief_deletions"("belief_id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
