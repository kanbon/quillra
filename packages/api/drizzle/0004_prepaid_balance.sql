CREATE TABLE "billing_balance_settings" (
	"user_id" text PRIMARY KEY NOT NULL,
	"warn_days" text,
	"warn_min_cents" integer,
	"warn_stage" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"project_id" text,
	"run_user_id" text,
	"cost_usd" double precision,
	"usd_to_eur_rate" double precision,
	"markup_percent" double precision,
	"reference" text NOT NULL,
	"note" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_ledger_reference_unique" UNIQUE("reference")
);
--> statement-breakpoint
ALTER TABLE "billing_balance_settings" ADD CONSTRAINT "billing_balance_settings_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_ledger" ADD CONSTRAINT "billing_ledger_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_ledger_user_created_idx" ON "billing_ledger" USING btree ("user_id","created_at");