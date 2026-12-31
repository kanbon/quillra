CREATE TABLE "billing_site_activations" (
	"project_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"period" text NOT NULL,
	"status" text NOT NULL,
	"fee_cents" integer NOT NULL,
	"project_name" text NOT NULL,
	"stripe_invoice_id" text,
	"hosted_invoice_url" text,
	"error" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_site_activations_stripe_invoice_id_unique" UNIQUE("stripe_invoice_id")
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "ai_budget_cents" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "ai_budget_notified_period" text;--> statement-breakpoint
ALTER TABLE "billing_site_activations" ADD CONSTRAINT "billing_site_activations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;