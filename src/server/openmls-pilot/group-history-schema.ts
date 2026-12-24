export const groupHistorySchema = `
  CREATE SEQUENCE openmls_pilot.group_history_copy_sequence AS bigint MAXVALUE 9007199254740991;
  CREATE TABLE openmls_pilot.group_history_copies (
    id uuid PRIMARY KEY,
    group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
    archive_id uuid REFERENCES openmls_pilot.group_archive_epochs(id),
    epoch integer NOT NULL CHECK(epoch>0),
    sender uuid NOT NULL,
    sequence bigint UNIQUE CHECK(sequence<=9007199254740991),
    ready boolean NOT NULL DEFAULT false,
    expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes'),
    proof jsonb,
    deleted_at timestamptz,
    charge bigint NOT NULL CHECK(charge>0),
    CHECK(ready=(sequence IS NOT NULL)),
    CHECK((proof IS NULL)=(deleted_at IS NOT NULL)),
    CHECK((archive_id IS NULL)=(deleted_at IS NOT NULL))
  );
  CREATE INDEX group_history_copy_order ON openmls_pilot.group_history_copies(group_id,sequence DESC);
  CREATE INDEX group_history_pending ON openmls_pilot.group_history_copies(group_id,expires_at) WHERE NOT ready;
  CREATE TABLE openmls_pilot.group_history_parts (
    copy uuid NOT NULL REFERENCES openmls_pilot.group_history_copies(id) ON DELETE CASCADE,
    position smallint NOT NULL CHECK(position BETWEEN 0 AND 11),
    payload bytea NOT NULL CHECK(octet_length(payload) BETWEEN 1 AND 262144),
    PRIMARY KEY(copy,position)
  );
  DO $$
  DECLARE action text; relations text; previous text;
  BEGIN
    FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
        WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
        ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
      EXECUTE format('CREATE TRIGGER content_usage_%s AFTER %s ON openmls_pilot.group_history_copies
        %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',
        lower(action),action,relations);
      EXECUTE format('CREATE TRIGGER quota_%s AFTER %s ON openmls_pilot.group_history_copies
        %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_group_quota(%L,%L)',
        lower(action),action,relations,'group_id','charge');
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.group_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.group_quota_totals AS
      SELECT group_id,sum(text_bytes)::bigint AS text_bytes,
        sum(media_bytes)::bigint AS media_bytes,
        sum(accepted_media_bytes)::bigint AS accepted_media_bytes
      FROM (SELECT * FROM ('||previous||') existing
            UNION ALL SELECT group_id,charge,0,0 FROM openmls_pilot.group_history_copies) charged
      GROUP BY group_id';
  END;
  $$;
`;
