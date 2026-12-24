export const groupMembershipSchema = `
  ALTER TABLE openmls_pilot.used_key_packages ALTER COLUMN message_id DROP NOT NULL;
  ALTER TABLE openmls_pilot.used_key_packages ADD COLUMN group_stage text,
    ADD CHECK((message_id IS NULL)<>(group_stage IS NULL));
  CREATE TABLE openmls_pilot.group_mls_members (
    group_id uuid NOT NULL,
    account_id uuid NOT NULL,
    device_id uuid NOT NULL,
    key_hash text NOT NULL,
    joined_stage text NOT NULL,
    joined_sequence bigint NOT NULL CHECK(joined_sequence>0),
    removed_sequence bigint CHECK(removed_sequence>joined_sequence),
    charge integer NOT NULL DEFAULT 512 CHECK(charge=512),
    PRIMARY KEY(group_id,device_id,joined_sequence),
    FOREIGN KEY(joined_stage,group_id) REFERENCES openmls_pilot.group_stages(id,group_id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX group_mls_current_member
    ON openmls_pilot.group_mls_members(group_id,device_id) WHERE removed_sequence IS NULL;
  CREATE INDEX group_mls_roster_order ON openmls_pilot.group_mls_members(group_id,account_id,device_id);
  DO $$
  DECLARE action text; relations text; previous text;
  BEGIN
    FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
        WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
        ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
      EXECUTE format('CREATE TRIGGER content_usage_%s AFTER %s ON openmls_pilot.group_mls_members
        %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',
        lower(action),action,relations);
      EXECUTE format('CREATE TRIGGER quota_%s AFTER %s ON openmls_pilot.group_mls_members
        %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_group_quota(%L,%L)',
        lower(action),action,relations,'group_id','charge');
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.group_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.group_quota_totals AS
      SELECT group_id,sum(text_bytes)::bigint AS text_bytes,
        sum(media_bytes)::bigint AS media_bytes,
        sum(accepted_media_bytes)::bigint AS accepted_media_bytes
      FROM (SELECT * FROM ('||previous||') existing
            UNION ALL SELECT group_id,charge,0,0 FROM openmls_pilot.group_mls_members) charged
      GROUP BY group_id';
  END;
  $$;
`;
