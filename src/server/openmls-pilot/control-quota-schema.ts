/** Control records are charged once globally and to their owning account. */
export const protectedControlQuotaSchema = `
  ALTER TABLE openmls_pilot.accounts ADD COLUMN charge bigint GENERATED ALWAYS AS (octet_length(capsule::text)::bigint+coalesce(octet_length(recovery_proof::text),0)+512) STORED;
  ALTER TABLE openmls_pilot.devices ADD COLUMN charge bigint GENERATED ALWAYS AS (octet_length(signing_key)::bigint+256) STORED;
  ALTER TABLE openmls_pilot.device_bindings ADD COLUMN charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED;
  ALTER TABLE openmls_pilot.archive_access ADD COLUMN charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED;
  ALTER TABLE openmls_pilot.device_key_packages ADD COLUMN charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED;
  ALTER TABLE openmls_pilot.used_key_packages ADD COLUMN charge bigint GENERATED ALWAYS AS (octet_length(hash)::bigint+256) STORED;

  CREATE FUNCTION openmls_pilot.track_capsule_usage() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE before_bytes bigint:=0; after_bytes bigint:=0;
    BEGIN
      IF TG_OP<>'DELETE' THEN SELECT coalesce(sum(charge),0) INTO after_bytes FROM new_rows; END IF;
      IF TG_OP<>'INSERT' THEN SELECT coalesce(sum(charge),0) INTO before_bytes FROM old_rows; END IF;
      IF after_bytes<>before_bytes THEN PERFORM hash_talk.add_content_usage(after_bytes-before_bytes); END IF;
      RETURN NULL;
    END;
  $$;
  DO $$
    DECLARE source text; action text; relations text; previous text; bytes bigint;
      sources text[]:=ARRAY['accounts','devices','device_bindings','archive_access','device_key_packages','used_key_packages'];
    BEGIN
      previous:=regexp_replace(pg_get_viewdef('hash_talk.account_quota_totals'::regclass,true),';[[:space:]]*$','');
      FOREACH source IN ARRAY sources LOOP
        EXECUTE format('SELECT coalesce(sum(charge),0)::bigint FROM openmls_pilot.%I',source) INTO bytes;
        IF bytes>0 THEN PERFORM hash_talk.add_content_usage(bytes); END IF;
        IF source<>'used_key_packages' THEN
          EXECUTE format('UPDATE hash_talk.account_quota_usage q SET used_bytes=q.used_bytes+t.bytes FROM (SELECT account_id,sum(charge)::bigint AS bytes FROM openmls_pilot.%I GROUP BY account_id) t WHERE t.account_id=q.account_id',source);
          previous:='SELECT account_id,sum(used_bytes)::bigint AS used_bytes FROM (SELECT * FROM ('||previous||') existing UNION ALL SELECT account_id,charge FROM openmls_pilot.'||quote_ident(source)||') charged GROUP BY account_id';
        END IF;
        FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
          relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows' ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
          EXECUTE format('CREATE TRIGGER protected_control_content_%s AFTER %s ON openmls_pilot.%I %s FOR EACH STATEMENT EXECUTE FUNCTION %s()',lower(action),action,source,relations,CASE WHEN source='accounts' THEN 'openmls_pilot.track_capsule_usage' ELSE 'hash_talk.track_statement_content_usage' END);
          IF source<>'used_key_packages' THEN
            EXECUTE format('CREATE TRIGGER protected_control_personal_%s AFTER %s ON openmls_pilot.%I %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_personal_quota(%L,%L)',lower(action),action,source,relations,'account','account_id');
          END IF;
        END LOOP;
      END LOOP;
      EXECUTE 'CREATE OR REPLACE VIEW hash_talk.account_quota_totals AS '||previous;
    END;
  $$;
`;
