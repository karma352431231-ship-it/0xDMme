/** The isolated direct pilot charges accepted content through the native personal and global ledgers. */
export const protectedDirectQuotaSchema = `
  CREATE FUNCTION openmls_pilot.direct_charges(copy jsonb, grants jsonb, sender uuid, recipient uuid)
  RETURNS TABLE(charge bigint,sender_charge bigint,recipient_charge bigint) LANGUAGE sql IMMUTABLE AS $$
    SELECT
      octet_length(copy::text)::bigint+4096+coalesce(sum(octet_length(g.envelope)+256),0),
      octet_length((copy#-'{archive,envelopes,recipient}')::text)::bigint+512+coalesce(sum(octet_length(g.envelope)+256) FILTER(WHERE g.account_id=sender),0),
      octet_length((copy#-'{archive,envelopes,sender}')::text)::bigint+512+coalesce(sum(octet_length(g.envelope)+256) FILTER(WHERE g.account_id=recipient),0)
    FROM jsonb_to_recordset(grants) AS g(account_id uuid,envelope text)
  $$;
  ALTER TABLE openmls_pilot.protected_deliveries ADD COLUMN charge bigint NOT NULL DEFAULT 512,
    ADD COLUMN sender_charge bigint NOT NULL DEFAULT 0, ADD COLUMN recipient_charge bigint NOT NULL DEFAULT 0,
    ADD CHECK(charge>=0 AND sender_charge>=0 AND recipient_charge>=0);
  WITH charges AS (
    SELECT m.id,c.* FROM openmls_pilot.protected_deliveries m
    CROSS JOIN LATERAL openmls_pilot.direct_charges(m.copy,coalesce((SELECT jsonb_agg(jsonb_build_object('account_id',g.account_id,'envelope',g.envelope)) FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id),'[]'::jsonb),m.sender,m.recipient) c
    WHERE m.deletion IS NULL
  ) UPDATE openmls_pilot.protected_deliveries m SET charge=c.charge,sender_charge=c.sender_charge,recipient_charge=c.recipient_charge FROM charges c WHERE c.id=m.id;
  SELECT hash_talk.add_content_usage(sum(charge)::bigint) FROM openmls_pilot.protected_deliveries HAVING sum(charge)>0;
  UPDATE hash_talk.account_quota_usage q SET used_bytes=q.used_bytes+charged.bytes FROM (
    SELECT account_id,sum(bytes)::bigint AS bytes FROM (SELECT sender AS account_id,sender_charge AS bytes FROM openmls_pilot.protected_deliveries UNION ALL SELECT recipient,recipient_charge FROM openmls_pilot.protected_deliveries) charges GROUP BY account_id
  ) charged WHERE q.account_id=charged.account_id;
  DO $$
  DECLARE action text; relations text; previous text;
  BEGIN
    FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows' WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows' ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
      EXECUTE format('CREATE TRIGGER protected_content_%s AFTER %s ON openmls_pilot.protected_deliveries %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',lower(action),action,relations);
      EXECUTE format('CREATE TRIGGER protected_personal_%s AFTER %s ON openmls_pilot.protected_deliveries %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_personal_quota(%L,%L)',lower(action),action,relations,'account_pair','sender');
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.account_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.account_quota_totals AS SELECT account_id,sum(used_bytes)::bigint AS used_bytes FROM (SELECT * FROM ('||previous||') existing UNION ALL SELECT sender,sender_charge FROM openmls_pilot.protected_deliveries UNION ALL SELECT recipient,recipient_charge FROM openmls_pilot.protected_deliveries) charged GROUP BY account_id';
  END;
  $$;
`;
