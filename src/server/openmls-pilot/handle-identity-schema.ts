/** Handle identities and device aliases use a distinct namespace. Account IDs
 * are internal quota owners and never selected as part of a peer response. */
export const protectedHandleIdentitySchema = `
  CREATE TABLE openmls_pilot.handle_identities (
    profile_id uuid PRIMARY KEY REFERENCES hash_talk.public_profiles(id),
    account_id uuid NOT NULL REFERENCES hash_talk.accounts(id),
    record jsonb NOT NULL,
    charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED
  );
  CREATE TABLE openmls_pilot.handle_archive_access (
    profile_id uuid NOT NULL REFERENCES openmls_pilot.handle_identities(profile_id),
    account_id uuid NOT NULL REFERENCES hash_talk.accounts(id),
    device_id uuid NOT NULL,
    record jsonb NOT NULL,
    charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
    PRIMARY KEY(profile_id,device_id)
  );
  CREATE UNIQUE INDEX handle_archive_key ON openmls_pilot.handle_archive_access ((record->'body'->>'archiveKey'));
  CREATE UNIQUE INDEX handle_signing_key ON openmls_pilot.handle_archive_access ((record->'body'->>'signingKey'));
  DO $$
  DECLARE source text; action text; relations text; previous text;
  BEGIN
    previous:=regexp_replace(pg_get_viewdef('hash_talk.account_quota_totals'::regclass,true),';[[:space:]]*$','');
    FOREACH source IN ARRAY ARRAY['handle_identities','handle_archive_access'] LOOP
      FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
        relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows' ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
        EXECUTE format('CREATE TRIGGER handle_content_%s AFTER %s ON openmls_pilot.%I %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',lower(action),action,source,relations);
        EXECUTE format('CREATE TRIGGER handle_personal_%s AFTER %s ON openmls_pilot.%I %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_personal_quota(%L,%L)',lower(action),action,source,relations,'account','account_id');
      END LOOP;
      previous:='SELECT account_id,sum(used_bytes)::bigint AS used_bytes FROM (SELECT * FROM ('||previous||') existing UNION ALL SELECT account_id,charge FROM openmls_pilot.'||quote_ident(source)||') charged GROUP BY account_id';
    END LOOP;
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.account_quota_totals AS '||previous;
  END;
  $$;
`;
