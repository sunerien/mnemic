CREATE TABLE IF NOT EXISTS "project_profiles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"compiled_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"stack" uuid[] NOT NULL,
	"progress" uuid[] NOT NULL,
	"issues" uuid[] NOT NULL,
	"other" uuid[] NOT NULL,
	CONSTRAINT "project_profiles_revision_check" CHECK ("project_profiles"."revision">0)
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "project_profiles" ADD CONSTRAINT "project_profiles_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_profiles_revision_idx" ON "project_profiles" USING btree ("project_id","revision");