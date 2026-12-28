CREATE TABLE "billing_customers" (
	"user_id" text PRIMARY KEY NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"default_payment_method_id" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_customers_stripe_customer_id_unique" UNIQUE("stripe_customer_id")
);
--> statement-breakpoint
CREATE TABLE "billing_invoices" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"period" text NOT NULL,
	"status" text NOT NULL,
	"stripe_invoice_id" text,
	"hosted_invoice_url" text,
	"active_sites" integer NOT NULL,
	"site_fee_cents" integer NOT NULL,
	"ai_cost_usd" double precision NOT NULL,
	"ai_markup_percent" double precision NOT NULL,
	"usd_to_eur_rate" double precision NOT NULL,
	"ai_fee_cents" integer NOT NULL,
	"total_cents" integer NOT NULL,
	"lines" text NOT NULL,
	"error" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_invoices_stripe_invoice_id_unique" UNIQUE("stripe_invoice_id")
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "billing_user_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "billing_user_id" text;--> statement-breakpoint
ALTER TABLE "billing_customers" ADD CONSTRAINT "billing_customers_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "billing_invoices_user_period_unique" ON "billing_invoices" USING btree ("user_id","period");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_billing_user_id_user_id_fk" FOREIGN KEY ("billing_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_billing_idx" ON "agent_runs" USING btree ("billing_user_id","created_at");--> statement-breakpoint
-- The paying admin of an existing project is the member who created it: its
-- earliest admin. Projects that the instance owner created stay unbilled.
UPDATE "projects" AS p
SET "billing_user_id" = creator."user_id"
FROM (
  SELECT DISTINCT ON (pm."project_id") pm."project_id", pm."user_id", u."instance_role"
  FROM "project_members" pm
  JOIN "user" u ON u."id" = pm."user_id"
  WHERE pm."role" = 'admin'
  ORDER BY pm."project_id", pm."created_at", pm."id"
) AS creator
WHERE creator."project_id" = p."id"
  AND creator."instance_role" IS DISTINCT FROM 'owner';
