-- Tracked senders become required for fetching email. Seed them for existing
-- users from the banks their email-sourced transactions already came from, so
-- those accounts keep syncing. Idempotent: existing rows are left untouched.
INSERT INTO "user_tracked_senders" ("user_id", "bank_id", "sender", "source")
SELECT DISTINCT ub."user_id", b."id", lower(trim(e."sender")), 'picked'
FROM (
  SELECT DISTINCT "user_id", "bank_id"
  FROM "transactions"
  WHERE "bank_id" IS NOT NULL AND "email_connection_id" IS NOT NULL
) ub
JOIN "banks" b ON b."id" = ub."bank_id" AND b."is_active" = true
CROSS JOIN LATERAL unnest(b."known_sender_emails") AS e("sender")
WHERE trim(e."sender") LIKE '%_@_%.__%'
ON CONFLICT ("user_id", "sender") DO NOTHING;
--> statement-breakpoint
INSERT INTO "user_tracked_senders" ("user_id", "bank_id", "sender", "source")
SELECT DISTINCT ub."user_id", b."id", '@' || ltrim(lower(trim(d."domain")), '@'), 'picked'
FROM (
  SELECT DISTINCT "user_id", "bank_id"
  FROM "transactions"
  WHERE "bank_id" IS NOT NULL AND "email_connection_id" IS NOT NULL
) ub
JOIN "banks" b ON b."id" = ub."bank_id" AND b."is_active" = true
CROSS JOIN LATERAL unnest(b."known_sender_domains") AS d("domain")
WHERE ltrim(lower(trim(d."domain")), '@') NOT IN (
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com'
)
AND ltrim(lower(trim(d."domain")), '@') LIKE '%_.__%'
ON CONFLICT ("user_id", "sender") DO NOTHING;
