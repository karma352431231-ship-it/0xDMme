-- Two public profile additions (owner decision 26/12/2026).
-- 1. A profile may refuse new handle conversations. Conversations that already
--    have a message are not affected; clearing keeps the row so the revision
--    keeps counting, like descriptions.
CREATE TABLE hash_talk.public_profile_dm_settings (
  profile_id uuid PRIMARY KEY REFERENCES hash_talk.public_profiles(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  closed boolean NOT NULL,
  charge integer NOT NULL DEFAULT 64 CHECK(charge=64)
) WITH (autovacuum_vacuum_scale_factor=0.05,autovacuum_vacuum_threshold=20,
  autovacuum_analyze_scale_factor=0.05,autovacuum_analyze_threshold=20);

-- 2. One sticker pack per community, edited by its owner and moderators from
--    their own public stickers. Followers add it to their sticker panel, and
--    the addition ends with the follow it depends on.
CREATE TABLE hash_talk.community_stickers (
  community_id uuid NOT NULL REFERENCES hash_talk.communities(id) ON DELETE CASCADE,
  sticker uuid NOT NULL REFERENCES hash_talk.public_stickers(id) ON DELETE CASCADE,
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  charge integer NOT NULL DEFAULT 64 CHECK(charge=64),
  PRIMARY KEY(community_id,sticker)
);
CREATE INDEX community_sticker_source ON hash_talk.community_stickers(sticker);

CREATE TABLE hash_talk.community_sticker_adds (
  community_id uuid NOT NULL,
  profile_id uuid NOT NULL,
  added_at timestamptz NOT NULL DEFAULT now(),
  charge integer NOT NULL DEFAULT 64 CHECK(charge=64),
  PRIMARY KEY(community_id,profile_id),
  FOREIGN KEY(community_id,profile_id)
    REFERENCES hash_talk.community_follows(community_id,profile_id) ON DELETE CASCADE
);
CREATE INDEX community_sticker_added ON hash_talk.community_sticker_adds(profile_id,community_id);

DO $$
DECLARE source text;
BEGIN
  FOREACH source IN ARRAY ARRAY['public_profile_dm_settings','community_stickers',
    'community_sticker_adds']
  LOOP
    EXECUTE format('CREATE TRIGGER content_usage_insert AFTER INSERT ON hash_talk.%I
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT
      EXECUTE FUNCTION hash_talk.track_statement_content_usage()',source);
    EXECUTE format('CREATE TRIGGER content_usage_update AFTER UPDATE ON hash_talk.%I
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
      EXECUTE FUNCTION hash_talk.track_statement_content_usage()',source);
    EXECUTE format('CREATE TRIGGER content_usage_delete AFTER DELETE ON hash_talk.%I
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT
      EXECUTE FUNCTION hash_talk.track_statement_content_usage()',source);
  END LOOP;
END;
$$;
