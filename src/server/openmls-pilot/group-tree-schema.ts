/** Pilot-only migration. Reuse the application's group and global quota ledgers. */
export const protectedGroupTreeSchema = `
  ALTER TABLE openmls_pilot.group_stages ADD COLUMN charge bigint;
  ALTER TABLE openmls_pilot.group_stages ADD COLUMN expires_at timestamptz
    NOT NULL DEFAULT (now()+interval '30 minutes');
  UPDATE openmls_pilot.group_stages SET charge =
    bytes + octet_length(proof::text) + 512 * (
      1 + jsonb_array_length(proof->'manifest'->'commit'->'parts') +
      coalesce(jsonb_array_length(proof->'manifest'->'welcome'->'parts'),0)
    );
  ALTER TABLE openmls_pilot.group_stages
    ALTER COLUMN charge SET NOT NULL,
    ADD CHECK (charge >= bytes),
    ADD UNIQUE (id,group_id);
  ALTER TABLE openmls_pilot.group_stage_parts
    DROP CONSTRAINT group_stage_parts_name_check,
    ADD CHECK (name IN ('commit','welcome','tree'));

  CREATE TABLE openmls_pilot.group_tree_blocks (
    group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
    hash text NOT NULL,
    bytes integer NOT NULL CHECK (bytes BETWEEN 29 AND 262144),
    charge bigint GENERATED ALWAYS AS (bytes::bigint + 512) STORED,
    payload bytea CHECK (octet_length(payload)=bytes),
    PRIMARY KEY (group_id,hash)
  );
  CREATE TABLE openmls_pilot.group_tree_stage_blocks (
    stage text NOT NULL,
    group_id uuid NOT NULL,
    hash text NOT NULL,
    PRIMARY KEY (stage,hash),
    FOREIGN KEY (stage,group_id)
      REFERENCES openmls_pilot.group_stages(id,group_id) ON DELETE CASCADE,
    FOREIGN KEY (group_id,hash)
      REFERENCES openmls_pilot.group_tree_blocks(group_id,hash)
      DEFERRABLE INITIALLY DEFERRED
  );
  CREATE INDEX group_tree_block_references
    ON openmls_pilot.group_tree_stage_blocks(group_id,hash);

  SELECT hash_talk.add_content_usage(sum(charge)::bigint)
    FROM openmls_pilot.group_stages HAVING sum(charge)>0;
  UPDATE hash_talk.group_quota_usage q SET text_bytes=q.text_bytes+charged.bytes
  FROM (SELECT group_id,sum(charge)::bigint AS bytes
        FROM openmls_pilot.group_stages GROUP BY group_id) charged
  WHERE q.group_id=charged.group_id;

  DO $$
  DECLARE source text; action text; relations text; previous text;
  BEGIN
    FOREACH source IN ARRAY ARRAY['group_stages','group_tree_blocks'] LOOP
      FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
        relations:=CASE action WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
          WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
          ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
        EXECUTE format('CREATE TRIGGER content_usage_%s AFTER %s ON openmls_pilot.%I
          %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',
          lower(action),action,source,relations);
        EXECUTE format('CREATE TRIGGER quota_%s AFTER %s ON openmls_pilot.%I
          %s FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_group_quota(%L,%L)',
          lower(action),action,source,relations,'group_id','charge');
      END LOOP;
    END LOOP;
    previous:=regexp_replace(pg_get_viewdef('hash_talk.group_quota_totals'::regclass,true),';[[:space:]]*$','');
    EXECUTE 'CREATE OR REPLACE VIEW hash_talk.group_quota_totals AS
      SELECT group_id,sum(text_bytes)::bigint AS text_bytes,
        sum(media_bytes)::bigint AS media_bytes,
        sum(accepted_media_bytes)::bigint AS accepted_media_bytes
      FROM (SELECT * FROM ('||previous||') existing
            UNION ALL SELECT group_id,charge,0,0 FROM openmls_pilot.group_stages
            UNION ALL SELECT group_id,charge,0,0 FROM openmls_pilot.group_tree_blocks) charged
      GROUP BY group_id';
  END;
  $$;
`;
