-- What a message told the model stood in its `text`, ahead of the words kept in `details`; Motoko now takes it as `context`.
-- A new database has no Motoko tables yet: its own migrations run after these.
DO $$
BEGIN
  IF to_regclass('motoko.durable_entries') IS NULL THEN
    RETURN;
  END IF;
  -- Materialized, so only messages are cast: a tool's result may hold text `jsonb` refuses.
  WITH message AS MATERIALIZED (
    SELECT "session", "seq", "entry"::jsonb AS "entry"
    FROM "motoko"."durable_entries"
    WHERE "entry" LIKE '{"type":"user",%' AND strpos("entry", '\u0000') = 0
  ),
  parts AS (
    SELECT "session", "seq", "entry", "entry" ->> 'text' AS "sent", "entry" #>> '{details,text}' AS "typed"
    FROM message
    WHERE "entry" -> 'details' ? 'text' AND NOT "entry" ? 'context'
  )
  UPDATE "motoko"."durable_entries" AS stored
  SET "entry" = (
    parts."entry" || jsonb_build_object(
      'text', parts."typed",
      'context', jsonb_build_array(
        CASE
          WHEN right(parts."sent", length(parts."typed")) = parts."typed"
            THEN rtrim(left(parts."sent", length(parts."sent") - length(parts."typed")), E'\n')
          -- A slash command was sent expanded, so the typed words are not in it.
          ELSE parts."sent"
        END
      ),
      'details', (parts."entry" -> 'details') - 'text'
    )
  )::text
  FROM parts
  WHERE stored."session" = parts."session" AND stored."seq" = parts."seq";
END $$;
