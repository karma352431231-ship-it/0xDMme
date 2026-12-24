export const ephemeralLinkSchema = `
  CREATE TABLE openmls_pilot.ephemeral_link_grants (
    kind text NOT NULL CHECK(kind IN ('private-once','public-once','group-once','status')),
    id uuid NOT NULL,
    account_id uuid NOT NULL REFERENCES hash_talk.accounts(id),
    device_id uuid NOT NULL,
    record jsonb NOT NULL,
    charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
    PRIMARY KEY(kind,id,account_id,device_id)
  );
  CREATE INDEX ephemeral_link_owner ON openmls_pilot.ephemeral_link_grants(account_id,device_id,kind,id);
  CREATE FUNCTION openmls_pilot.remove_linked_once() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP<>'DELETE' THEN IF NEW.consumed_at IS NULL THEN RETURN NULL; END IF; END IF;
    DELETE FROM openmls_pilot.ephemeral_link_grants WHERE kind=OLD.scope||'-once' AND id=OLD.id AND account_id=OLD.recipient;
    RETURN NULL;
  END; $$;
  CREATE TRIGGER linked_once_removed AFTER DELETE OR UPDATE OF consumed_at ON hash_talk.view_once_payloads FOR EACH ROW EXECUTE FUNCTION openmls_pilot.remove_linked_once();
  CREATE FUNCTION openmls_pilot.remove_linked_group_once() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP<>'DELETE' THEN IF NEW.consumed_at IS NULL THEN RETURN NULL; END IF; END IF;
    DELETE FROM openmls_pilot.ephemeral_link_grants WHERE kind='group-once' AND id=OLD.message_id AND account_id=OLD.account_id;
    RETURN NULL;
  END; $$;
  CREATE TRIGGER linked_group_once_removed AFTER DELETE OR UPDATE OF consumed_at ON hash_talk.group_view_once_deliveries FOR EACH ROW EXECUTE FUNCTION openmls_pilot.remove_linked_group_once();
  CREATE FUNCTION openmls_pilot.remove_linked_status() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN DELETE FROM openmls_pilot.ephemeral_link_grants WHERE kind='status' AND id=OLD.status_id AND account_id=OLD.account_id; RETURN NULL; END; $$;
  CREATE TRIGGER linked_status_removed AFTER DELETE ON hash_talk.status_recipients FOR EACH ROW EXECUTE FUNCTION openmls_pilot.remove_linked_status();
  DO $$ DECLARE action text; relations text; previous text;
  BEGIN
    FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows' ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
      EXECUTE format('CREATE TRIGGER ephemeral_link_content_%s AFTER %s ON openmls_pilot.ephemeral_link_grants %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',lower(action),action,relations);
      EXECUTE format('CREATE TRIGGER ephemeral_link_personal_%s AFTER %s ON openmls_pilot.ephemeral_link_grants %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_personal_quota(%L,%L)',lower(action),action,relations,'account','account_id');
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.account_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.account_quota_totals AS SELECT account_id,sum(used_bytes)::bigint AS used_bytes FROM (SELECT * FROM ('||previous||') existing UNION ALL SELECT account_id,charge FROM openmls_pilot.ephemeral_link_grants) charged GROUP BY account_id';
  END; $$;
`;
