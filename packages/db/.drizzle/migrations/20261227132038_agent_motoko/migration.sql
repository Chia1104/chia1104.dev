-- Conversations from before Motoko cannot be read by it, so they go; what they cost and what they taught stays.
DELETE FROM "agent"."session";--> statement-breakpoint
ALTER TABLE "agent"."tool_approval" DROP CONSTRAINT "tool_approval_relay_run_id_run_id_fkey";--> statement-breakpoint
ALTER TABLE "agent"."tool_approval" DROP CONSTRAINT "tool_approval_run_id_run_id_fkey";--> statement-breakpoint
ALTER TABLE "agent"."usage_ledger" DROP CONSTRAINT "usage_ledger_run_id_run_id_fkey";--> statement-breakpoint
DROP TABLE "agent"."run";--> statement-breakpoint
DROP TABLE "agent"."session_entry";--> statement-breakpoint
DROP TABLE "agent"."tool_approval";--> statement-breakpoint
ALTER TABLE "agent"."session" ADD COLUMN "instance" text NOT NULL;--> statement-breakpoint
ALTER TABLE "agent"."session" ADD COLUMN "conversation_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "agent"."session" ADD COLUMN "running_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent"."writing_session" ADD COLUMN "consolidated_cursor" text;--> statement-breakpoint
ALTER TABLE "agent"."session" DROP COLUMN "active_tool_names";--> statement-breakpoint
ALTER TABLE "agent"."session" DROP COLUMN "runtime_config";--> statement-breakpoint
ALTER TABLE "agent"."session" DROP COLUMN "config_version";--> statement-breakpoint
ALTER TABLE "agent"."session" DROP COLUMN "leaf_entry_id";--> statement-breakpoint
ALTER TABLE "agent"."session" DROP COLUMN "forked_from_entry_id";--> statement-breakpoint
ALTER TABLE "agent"."writing_session" DROP COLUMN "consolidated_leaf_id";--> statement-breakpoint
ALTER TABLE "agent"."usage_ledger" DROP COLUMN "run_id";--> statement-breakpoint
ALTER TABLE "agent"."usage_ledger" DROP COLUMN "entry_id";