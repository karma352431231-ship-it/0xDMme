export const protectedHandlePackageSchema = `
  CREATE TABLE openmls_pilot.handle_key_packages (
    account_id uuid NOT NULL,
    device_id uuid NOT NULL,
    owner_account uuid NOT NULL REFERENCES hash_talk.accounts(id),
    directory text NOT NULL,
    hash text PRIMARY KEY,
    record jsonb NOT NULL,
    charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
    FOREIGN KEY(account_id,device_id) REFERENCES openmls_pilot.handle_archive_access(profile_id,device_id)
  );
  CREATE INDEX handle_package_device ON openmls_pilot.handle_key_packages(account_id,device_id,directory,hash);
  CREATE VIEW openmls_pilot.handle_package_offers AS SELECT account_id,device_id,directory,hash,record,0 AS priority FROM openmls_pilot.handle_key_packages;
  CREATE TABLE openmls_pilot.handle_used_key_packages (
    hash text PRIMARY KEY,
    message_id uuid NOT NULL REFERENCES hash_talk.social_messages(id),
    account_id uuid NOT NULL,
    device_id uuid NOT NULL,
    charge bigint GENERATED ALWAYS AS (octet_length(hash)::bigint+256) STORED
  );
  CREATE UNIQUE INDEX protected_handle_live_packet ON hash_talk.social_messages ((body->>'liveHash')) WHERE body->>'version'='2' AND body ? 'liveHash';
  CREATE INDEX handle_used_package_device ON openmls_pilot.handle_used_key_packages(account_id,device_id,hash);
  DO $$
  DECLARE source text; action text; relations text; previous text;
  BEGIN
    FOREACH source IN ARRAY ARRAY['handle_key_packages','handle_used_key_packages'] LOOP
      FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
        relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows' ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
        EXECUTE format('CREATE TRIGGER handle_package_content_%s AFTER %s ON openmls_pilot.%I %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',lower(action),action,source,relations);
        IF source='handle_key_packages' THEN
          EXECUTE format('CREATE TRIGGER handle_package_personal_%s AFTER %s ON openmls_pilot.%I %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_personal_quota(%L,%L)',lower(action),action,source,relations,'account','owner_account');
        END IF;
      END LOOP;
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.account_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.account_quota_totals AS SELECT account_id,sum(used_bytes)::bigint AS used_bytes FROM (SELECT * FROM ('||previous||') existing UNION ALL SELECT owner_account,charge FROM openmls_pilot.handle_key_packages) charged GROUP BY account_id';
  END;
  $$;
`;
