-- Retire the AI template parser (replaced by the rule parser in #197).
-- No CASCADE: if anything unexpected depends on these, fail instead of
-- silently dropping it. template_rules first, it references the other two.
DROP TABLE IF EXISTS "template_rules";--> statement-breakpoint
DROP TABLE IF EXISTS "parser_templates";--> statement-breakpoint
DROP TABLE IF EXISTS "parser_rules";--> statement-breakpoint
-- Redacted samples of bank email layouts, only used to prompt the AI.
DROP TABLE IF EXISTS "bank_email_blueprints";--> statement-breakpoint
ALTER TABLE "transactions" DROP COLUMN IF EXISTS "parser_template_id";--> statement-breakpoint
-- The daily cap on AI extraction calls; AI no longer reads email.
ALTER TABLE "email_connections" DROP COLUMN IF EXISTS "ai_extraction_calls_today";--> statement-breakpoint
ALTER TABLE "email_connections" DROP COLUMN IF EXISTS "ai_extraction_calls_reset_at";
