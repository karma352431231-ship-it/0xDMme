export const groupArchiveSchema = `
  CREATE TABLE openmls_pilot.group_archive_epochs (
    id uuid PRIMARY KEY,
    group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
    cut text NOT NULL,
    epoch integer NOT NULL CHECK(epoch>0),
    ready boolean NOT NULL DEFAULT false,
    expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes'),
    proof jsonb NOT NULL,
    charge bigint NOT NULL CHECK(charge>0),
    UNIQUE(group_id,cut)
  );
  CREATE TABLE openmls_pilot.group_archive_pages (
    archive uuid NOT NULL REFERENCES openmls_pilot.group_archive_epochs(id) ON DELETE CASCADE,
    position smallint NOT NULL CHECK(position BETWEEN 0 AND 51),
    body jsonb NOT NULL CHECK(octet_length(body::text)<=600000),
    PRIMARY KEY(archive,position)
  );
  DO $$
  DECLARE action text; relations text; previous text;
  BEGIN
    FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
        WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
        ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
      EXECUTE format('CREATE TRIGGER content_usage_%s AFTER %s ON openmls_pilot.group_archive_epochs
        %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',
        lower(action),action,relations);
      EXECUTE format('CREATE TRIGGER quota_%s AFTER %s ON openmls_pilot.group_archive_epochs
        %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_group_quota(%L,%L)',
        lower(action),action,relations,'group_id','charge');
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.group_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.group_quota_totals AS
      SELECT group_id,sum(text_bytes)::bigint AS text_bytes,
        sum(media_bytes)::bigint AS media_bytes,sum(accepted_media_bytes)::bigint AS accepted_media_bytes
      FROM (SELECT * FROM ('||previous||') existing
            UNION ALL SELECT group_id,charge,0,0 FROM openmls_pilot.group_archive_epochs) charged
      GROUP BY group_id';
  END;
  $$;
`;
