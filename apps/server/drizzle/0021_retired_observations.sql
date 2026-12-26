CREATE TABLE IF NOT EXISTS "retired_observations" (
	"observation_id" uuid PRIMARY KEY NOT NULL,
	"belief_id" uuid NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "retired_observations" ADD CONSTRAINT "retired_observations_observation_id_observations_id_fk" FOREIGN KEY ("observation_id") REFERENCES "public"."observations"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
