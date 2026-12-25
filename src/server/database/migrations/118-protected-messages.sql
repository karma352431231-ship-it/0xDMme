-- End-to-end protected messages: device identities, delivery copies, group
-- stages and encrypted history. Every table is empty and unused until the
-- server enables message protection. Contents are ciphertext and signed public
-- records; no key that opens a message is stored here.

-- Recovery capsules and device keys.
CREATE TABLE hash_talk.protected_accounts (
  account_id uuid PRIMARY KEY REFERENCES hash_talk.accounts(id),
  capsule jsonb NOT NULL,
  recovery_proof jsonb,
  charge bigint GENERATED ALWAYS AS (octet_length(capsule::text)::bigint+coalesce(octet_length(recovery_proof::text),0)+512) STORED
);
CREATE TABLE hash_talk.protected_devices (
  account_id uuid NOT NULL REFERENCES hash_talk.protected_accounts(account_id),
  device_id uuid NOT NULL,
  signing_key text NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(signing_key)::bigint+256) STORED,
  PRIMARY KEY(account_id,device_id)
);
CREATE TABLE hash_talk.protected_device_bindings (
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
  PRIMARY KEY(account_id,device_id),
  FOREIGN KEY(account_id,device_id) REFERENCES hash_talk.protected_devices(account_id,device_id)
);
CREATE TABLE hash_talk.protected_archive_access (
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
  PRIMARY KEY(account_id,device_id),
  FOREIGN KEY(account_id,device_id) REFERENCES hash_talk.protected_devices(account_id,device_id)
);
CREATE UNIQUE INDEX protected_archive_device_key
  ON hash_talk.protected_archive_access((record->'body'->>'archiveKey'));
CREATE TABLE hash_talk.protected_recovery_attempts (
  account_id uuid NOT NULL REFERENCES hash_talk.protected_accounts(account_id),
  device_id uuid NOT NULL,
  challenge uuid NOT NULL,
  capsule_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  directory text,
  PRIMARY KEY(account_id,device_id)
);

-- Direct messages share the acceptance order of the unprotected packets.
CREATE TABLE hash_talk.protected_deliveries (
  id uuid PRIMARY KEY,
  sender uuid NOT NULL REFERENCES hash_talk.protected_accounts(account_id),
  recipient uuid NOT NULL REFERENCES hash_talk.protected_accounts(account_id),
  hash text NOT NULL,
  live_message_hash text UNIQUE,
  copy jsonb NOT NULL,
  sequence bigint NOT NULL DEFAULT nextval('hash_talk.message_packets_sequence_seq'),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  deletion jsonb,
  read_locally boolean NOT NULL DEFAULT false,
  read_epoch integer,
  charge bigint NOT NULL DEFAULT 512,
  sender_charge bigint NOT NULL DEFAULT 0,
  recipient_charge bigint NOT NULL DEFAULT 0,
  kind text NOT NULL DEFAULT 'text' CHECK(kind IN ('text','attachment','profile')),
  -- The account's own copy was read by a device that has no grant.
  recipient_received boolean NOT NULL DEFAULT false,
  CHECK(charge>=0 AND sender_charge>=0 AND recipient_charge>=0)
);
CREATE INDEX protected_thread_order
  ON hash_talk.protected_deliveries(sender,recipient,sequence DESC);
CREATE INDEX protected_relation_target
  ON hash_talk.protected_deliveries((copy->'manifest'->'relation'->>'id'),sequence DESC)
  WHERE copy->'manifest' ? 'relation';
CREATE INDEX protected_private_profile
  ON hash_talk.protected_deliveries(sender,recipient,sequence DESC) WHERE kind='profile';
-- A grant is charged through its delivery, including copies for linked devices.
CREATE TABLE hash_talk.protected_grants (
  message_id uuid NOT NULL REFERENCES hash_talk.protected_deliveries(id),
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  envelope text NOT NULL,
  received boolean NOT NULL DEFAULT false,
  sequence bigint GENERATED ALWAYS AS IDENTITY,
  link_proof jsonb,
  PRIMARY KEY(message_id,account_id,device_id),
  FOREIGN KEY(account_id,device_id) REFERENCES hash_talk.protected_archive_access(account_id,device_id)
);
CREATE INDEX protected_pending_grants
  ON hash_talk.protected_grants(account_id,device_id,sequence) WHERE NOT received;
CREATE FUNCTION hash_talk.protected_direct_charges(copy jsonb,grants jsonb,sender uuid,recipient uuid)
RETURNS TABLE(charge bigint,sender_charge bigint,recipient_charge bigint)
LANGUAGE sql IMMUTABLE AS $$
  SELECT
    octet_length(copy::text)::bigint+4096+coalesce(sum(octet_length(g.envelope)+256),0),
    octet_length((copy#-'{archive,envelopes,recipient}')::text)::bigint+512+coalesce(sum(octet_length(g.envelope)+256) FILTER(WHERE g.account_id=sender),0),
    octet_length((copy#-'{archive,envelopes,sender}')::text)::bigint+512+coalesce(sum(octet_length(g.envelope)+256) FILTER(WHERE g.account_id=recipient),0)
  FROM jsonb_to_recordset(grants) AS g(account_id uuid,envelope text)
$$;

-- Single-use key packages offered by each device.
CREATE TABLE hash_talk.protected_device_key_packages (
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  directory text NOT NULL,
  hash text NOT NULL,
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
  PRIMARY KEY(account_id,device_id,hash),
  FOREIGN KEY(account_id,device_id) REFERENCES hash_talk.protected_devices(account_id,device_id)
);
CREATE VIEW hash_talk.protected_device_package_offers AS
  SELECT account_id,device_id,directory,hash,record,0 AS priority
  FROM hash_talk.protected_device_key_packages
  UNION ALL
  SELECT account_id,device_id,record->'body'->>'directory',
    encode(sha256(convert_to(record->'body'->>'keyPackage','UTF8')),'hex'),record,1
  FROM hash_talk.protected_device_bindings;
CREATE TABLE hash_talk.protected_used_key_packages (
  hash text PRIMARY KEY,
  message_id uuid REFERENCES hash_talk.protected_deliveries(id),
  group_stage text,
  account_id uuid,
  device_id uuid,
  charge bigint GENERATED ALWAYS AS (octet_length(hash)::bigint+256) STORED,
  CHECK((message_id IS NULL)<>(group_stage IS NULL)),
  CHECK((account_id IS NULL)=(device_id IS NULL))
);

-- Public-profile conversations use their own identities, never the account's.
CREATE TABLE hash_talk.protected_handle_identities (
  profile_id uuid PRIMARY KEY REFERENCES hash_talk.public_profiles(id),
  account_id uuid NOT NULL REFERENCES hash_talk.accounts(id),
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED
);
CREATE TABLE hash_talk.protected_handle_archive_access (
  profile_id uuid NOT NULL REFERENCES hash_talk.protected_handle_identities(profile_id),
  account_id uuid NOT NULL REFERENCES hash_talk.accounts(id),
  device_id uuid NOT NULL,
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
  PRIMARY KEY(profile_id,device_id)
);
CREATE UNIQUE INDEX protected_handle_archive_key
  ON hash_talk.protected_handle_archive_access((record->'body'->>'archiveKey'));
CREATE UNIQUE INDEX protected_handle_signing_key
  ON hash_talk.protected_handle_archive_access((record->'body'->>'signingKey'));
CREATE TABLE hash_talk.protected_handle_key_packages (
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  owner_account uuid NOT NULL REFERENCES hash_talk.accounts(id),
  directory text NOT NULL,
  hash text PRIMARY KEY,
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
  FOREIGN KEY(account_id,device_id)
    REFERENCES hash_talk.protected_handle_archive_access(profile_id,device_id)
);
CREATE INDEX protected_handle_package_device
  ON hash_talk.protected_handle_key_packages(account_id,device_id,directory,hash);
CREATE VIEW hash_talk.protected_handle_package_offers AS
  SELECT account_id,device_id,directory,hash,record,0 AS priority
  FROM hash_talk.protected_handle_key_packages;
CREATE TABLE hash_talk.protected_handle_used_key_packages (
  hash text PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES hash_talk.social_messages(id),
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(hash)::bigint+256) STORED
);
CREATE INDEX protected_handle_used_package_device
  ON hash_talk.protected_handle_used_key_packages(account_id,device_id,hash);
CREATE UNIQUE INDEX protected_handle_live_packet
  ON hash_talk.social_messages((body->>'liveHash'))
  WHERE body->>'version'='2' AND body ? 'liveHash';
-- Charged through the message, like the direct copies for linked devices.
CREATE TABLE hash_talk.protected_handle_link_grants (
  message_id uuid NOT NULL REFERENCES hash_talk.social_messages(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL,
  device_id uuid NOT NULL,
  record jsonb NOT NULL,
  PRIMARY KEY(message_id,profile_id,device_id)
);
CREATE INDEX protected_handle_link_target
  ON hash_talk.protected_handle_link_grants(profile_id,device_id,message_id);
CREATE FUNCTION hash_talk.remove_collected_handle_grants() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.body IS NULL OR NEW.body->>'kind'='deleted' THEN
    DELETE FROM hash_talk.protected_handle_link_grants WHERE message_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER remove_protected_handle_grants AFTER UPDATE OF body ON hash_talk.social_messages
  FOR EACH ROW WHEN(OLD.body->>'version'='2')
  EXECUTE FUNCTION hash_talk.remove_collected_handle_grants();

-- Group stages: one admitted commit per group change, with its key tree.
CREATE TABLE hash_talk.protected_group_stages (
  id text PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
  sequence bigint NOT NULL CHECK(sequence>0),
  epoch integer NOT NULL CHECK(epoch>0),
  ready boolean NOT NULL DEFAULT false,
  bytes bigint NOT NULL CHECK(bytes>0),
  proof jsonb NOT NULL,
  charge bigint NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes'),
  live_ready boolean NOT NULL DEFAULT false,
  UNIQUE(group_id,sequence),
  UNIQUE(id,group_id),
  CHECK(charge>=bytes)
);
CREATE INDEX protected_group_stage_drafts
  ON hash_talk.protected_group_stages(expires_at) WHERE NOT ready;
CREATE TABLE hash_talk.protected_group_stage_parts (
  stage text NOT NULL REFERENCES hash_talk.protected_group_stages(id) ON DELETE CASCADE,
  name text NOT NULL CHECK(name IN ('commit','welcome','tree')),
  position smallint NOT NULL CHECK(position BETWEEN 0 AND 255),
  payload bytea NOT NULL CHECK(octet_length(payload) BETWEEN 1 AND 262144),
  PRIMARY KEY(stage,name,position)
);
CREATE TABLE hash_talk.protected_group_tree_blocks (
  group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
  hash text NOT NULL,
  bytes integer NOT NULL CHECK(bytes BETWEEN 29 AND 262144),
  charge bigint GENERATED ALWAYS AS (bytes::bigint+512) STORED,
  payload bytea CHECK(octet_length(payload)=bytes),
  PRIMARY KEY(group_id,hash)
);
CREATE TABLE hash_talk.protected_group_tree_stage_blocks (
  stage text NOT NULL,
  group_id uuid NOT NULL,
  hash text NOT NULL,
  PRIMARY KEY(stage,hash),
  FOREIGN KEY(stage,group_id)
    REFERENCES hash_talk.protected_group_stages(id,group_id) ON DELETE CASCADE,
  FOREIGN KEY(group_id,hash)
    REFERENCES hash_talk.protected_group_tree_blocks(group_id,hash) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX protected_group_tree_block_references
  ON hash_talk.protected_group_tree_stage_blocks(group_id,hash);
CREATE TABLE hash_talk.protected_group_mls_members (
  group_id uuid NOT NULL,
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  key_hash text NOT NULL,
  joined_stage text NOT NULL,
  joined_sequence bigint NOT NULL CHECK(joined_sequence>0),
  removed_sequence bigint CHECK(removed_sequence>joined_sequence),
  charge integer NOT NULL DEFAULT 512 CHECK(charge=512),
  PRIMARY KEY(group_id,account_id,device_id,joined_sequence),
  FOREIGN KEY(joined_stage,group_id)
    REFERENCES hash_talk.protected_group_stages(id,group_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX protected_group_mls_current_member
  ON hash_talk.protected_group_mls_members(group_id,account_id,device_id) WHERE removed_sequence IS NULL;
CREATE INDEX protected_group_mls_roster_order
  ON hash_talk.protected_group_mls_members(group_id,account_id,device_id);

-- Encrypted group history: an audience archive and one copy per message.
CREATE TABLE hash_talk.protected_group_archive_epochs (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
  cut text NOT NULL,
  epoch integer NOT NULL CHECK(epoch>0),
  ready boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes'),
  proof jsonb NOT NULL,
  charge bigint NOT NULL CHECK(charge>0)
);
-- A device that becomes ready needs another archive for the same audience.
CREATE INDEX protected_group_archive_audience
  ON hash_talk.protected_group_archive_epochs(group_id,cut);
CREATE INDEX protected_group_archive_drafts
  ON hash_talk.protected_group_archive_epochs(expires_at) WHERE NOT ready;
CREATE TABLE hash_talk.protected_group_archive_pages (
  archive uuid NOT NULL REFERENCES hash_talk.protected_group_archive_epochs(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK(position BETWEEN 0 AND 51),
  body jsonb NOT NULL CHECK(octet_length(body::text)<=600000),
  PRIMARY KEY(archive,position)
);
-- Charged through the archive.
CREATE TABLE hash_talk.protected_group_link_grants (
  archive uuid NOT NULL REFERENCES hash_talk.protected_group_archive_epochs(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  device_id uuid NOT NULL,
  record jsonb NOT NULL,
  PRIMARY KEY(archive,account_id,device_id)
);
CREATE INDEX protected_group_link_target
  ON hash_talk.protected_group_link_grants(account_id,device_id,archive);
CREATE SEQUENCE hash_talk.protected_group_history_copy_sequence MAXVALUE 9007199254740991;
CREATE TABLE hash_talk.protected_group_history_copies (
  id uuid PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
  archive_id uuid REFERENCES hash_talk.protected_group_archive_epochs(id),
  epoch integer NOT NULL CHECK(epoch>0),
  sender uuid NOT NULL,
  sequence bigint UNIQUE CHECK(sequence<=9007199254740991),
  ready boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 minutes'),
  proof jsonb,
  deleted_at timestamptz,
  charge bigint NOT NULL CHECK(charge>0),
  live_hash text UNIQUE,
  proof_hash text CHECK(proof_hash ~ '^[a-f0-9]{64}$'),
  publisher_device uuid,
  CHECK(ready=(sequence IS NOT NULL)),
  CHECK((proof IS NULL)=(deleted_at IS NOT NULL)),
  CHECK((archive_id IS NULL)=(deleted_at IS NOT NULL))
);
CREATE INDEX protected_group_history_copy_order
  ON hash_talk.protected_group_history_copies(group_id,sequence DESC);
CREATE INDEX protected_group_history_pending
  ON hash_talk.protected_group_history_copies(group_id,expires_at) WHERE NOT ready;
CREATE INDEX protected_group_history_drafts
  ON hash_talk.protected_group_history_copies(expires_at) WHERE NOT ready;
CREATE INDEX protected_group_history_archive
  ON hash_talk.protected_group_history_copies(archive_id) WHERE ready AND archive_id IS NOT NULL;
CREATE TABLE hash_talk.protected_group_history_parts (
  copy uuid NOT NULL REFERENCES hash_talk.protected_group_history_copies(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK(position BETWEEN 0 AND 11),
  payload bytea NOT NULL CHECK(octet_length(payload) BETWEEN 1 AND 262144),
  PRIMARY KEY(copy,position)
);
CREATE FUNCTION hash_talk.clear_indexed_group_history() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.body IS NOT NULL AND NEW.body IS NULL AND OLD.body->>'version'='2' THEN
    DELETE FROM hash_talk.protected_group_history_parts WHERE copy=NEW.id;
    UPDATE hash_talk.protected_group_history_copies
      SET archive_id=NULL,proof=NULL,deleted_at=clock_timestamp(),charge=512
      WHERE id=NEW.id AND ready AND proof IS NOT NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER protected_group_index_removal AFTER UPDATE OF body ON hash_talk.group_packets
  FOR EACH ROW WHEN(OLD.body IS NOT NULL AND NEW.body IS NULL)
  EXECUTE FUNCTION hash_talk.clear_indexed_group_history();

-- Keys of view-once items and stories re-shared with the owner's new device.
CREATE TABLE hash_talk.protected_ephemeral_link_grants (
  kind text NOT NULL CHECK(kind IN ('private-once','public-once','group-once','status')),
  id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES hash_talk.accounts(id),
  device_id uuid NOT NULL,
  record jsonb NOT NULL,
  charge bigint GENERATED ALWAYS AS (octet_length(record::text)::bigint+512) STORED,
  PRIMARY KEY(kind,id,account_id,device_id)
);
CREATE INDEX protected_ephemeral_link_owner
  ON hash_talk.protected_ephemeral_link_grants(account_id,device_id,kind,id);
CREATE FUNCTION hash_talk.remove_linked_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'DELETE' THEN IF NEW.consumed_at IS NULL THEN RETURN NULL; END IF; END IF;
  DELETE FROM hash_talk.protected_ephemeral_link_grants
    WHERE kind=OLD.scope||'-once' AND id=OLD.id AND account_id=OLD.recipient;
  RETURN NULL;
END;
$$;
CREATE TRIGGER linked_once_removed AFTER DELETE OR UPDATE OF consumed_at ON hash_talk.view_once_payloads
  FOR EACH ROW EXECUTE FUNCTION hash_talk.remove_linked_once();
CREATE FUNCTION hash_talk.remove_linked_group_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'DELETE' THEN IF NEW.consumed_at IS NULL THEN RETURN NULL; END IF; END IF;
  DELETE FROM hash_talk.protected_ephemeral_link_grants
    WHERE kind='group-once' AND id=OLD.message_id AND account_id=OLD.account_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER linked_group_once_removed AFTER DELETE OR UPDATE OF consumed_at ON hash_talk.group_view_once_deliveries
  FOR EACH ROW EXECUTE FUNCTION hash_talk.remove_linked_group_once();
CREATE FUNCTION hash_talk.remove_linked_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM hash_talk.protected_ephemeral_link_grants
    WHERE kind='status' AND id=OLD.status_id AND account_id=OLD.account_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER linked_status_removed AFTER DELETE ON hash_talk.status_recipients
  FOR EACH ROW EXECUTE FUNCTION hash_talk.remove_linked_status();

-- A protected story envelope carries one sealed key per device.
ALTER TABLE hash_talk.status_recipients
  DROP CONSTRAINT status_recipients_envelope_check,
  DROP CONSTRAINT status_recipients_charge_check;
ALTER TABLE hash_talk.status_recipients ADD CONSTRAINT status_recipients_versioned_envelope CHECK(
  charge>=512 AND (CASE WHEN envelope->>'version'='2'
    THEN octet_length(envelope::text)<=131072 AND charge<=131584
    ELSE octet_length(envelope::text)<=16384 AND charge<=32768 END));

-- Bounded batch used by group retention when a group is cleared or deleted.
CREATE FUNCTION hash_talk.clear_protected_group_content(scope uuid)
RETURNS TABLE(changed boolean,pending boolean) LANGUAGE plpgsql AS $$
DECLARE copies uuid[];
BEGIN
  SELECT array_agg(id) INTO copies FROM (
    SELECT id FROM hash_talk.protected_group_history_copies
    WHERE group_id=scope AND ready AND proof IS NOT NULL
    ORDER BY sequence LIMIT 8
  ) selected;
  changed:=coalesce(cardinality(copies),0)>0;
  DELETE FROM hash_talk.protected_group_history_parts WHERE copy=ANY(copies);
  UPDATE hash_talk.protected_group_history_copies
    SET archive_id=NULL,proof=NULL,deleted_at=clock_timestamp(),charge=512
    WHERE id=ANY(copies);
  DELETE FROM hash_talk.protected_group_history_copies WHERE id IN (
    SELECT id FROM hash_talk.protected_group_history_copies
    WHERE group_id=scope AND NOT ready ORDER BY expires_at LIMIT 8
  );
  DELETE FROM hash_talk.protected_group_archive_pages WHERE (archive,position) IN (
    SELECT p.archive,p.position FROM hash_talk.protected_group_archive_pages p
    JOIN hash_talk.protected_group_archive_epochs e ON e.id=p.archive
    WHERE e.group_id=scope
    AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_history_copies c WHERE c.archive_id=e.id)
    ORDER BY p.archive,p.position LIMIT 16
  );
  DELETE FROM hash_talk.protected_group_archive_epochs WHERE id IN (
    SELECT e.id FROM hash_talk.protected_group_archive_epochs e WHERE group_id=scope
    AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_archive_pages p WHERE p.archive=e.id)
    AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_history_copies c WHERE c.archive_id=e.id)
    LIMIT 8
  );
  DELETE FROM hash_talk.protected_group_stage_parts WHERE (stage,name,position) IN (
    SELECT p.stage,p.name,p.position FROM hash_talk.protected_group_stage_parts p
    JOIN hash_talk.protected_group_stages s ON s.id=p.stage
    WHERE s.group_id=scope ORDER BY p.stage,p.name,p.position LIMIT 32
  );
  DELETE FROM hash_talk.protected_group_stages WHERE id IN (
    SELECT s.id FROM hash_talk.protected_group_stages s WHERE group_id=scope
    AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_stage_parts p WHERE p.stage=s.id)
    LIMIT 8
  );
  DELETE FROM hash_talk.protected_group_tree_blocks WHERE (group_id,hash) IN (
    SELECT b.group_id,b.hash FROM hash_talk.protected_group_tree_blocks b WHERE b.group_id=scope
    AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_tree_stage_blocks r
      WHERE r.group_id=b.group_id AND r.hash=b.hash)
    LIMIT 32
  );
  SELECT EXISTS(SELECT 1 FROM hash_talk.protected_group_history_copies
    WHERE group_id=scope AND (NOT ready OR proof IS NOT NULL))
    OR EXISTS(SELECT 1 FROM hash_talk.protected_group_archive_epochs WHERE group_id=scope)
    OR EXISTS(SELECT 1 FROM hash_talk.protected_group_stages WHERE group_id=scope)
    OR EXISTS(SELECT 1 FROM hash_talk.protected_group_tree_blocks WHERE group_id=scope)
  INTO pending;
  RETURN NEXT;
END;
$$;

-- Every charged table feeds the global ledger and its owner's quota ledger.
-- Consumed key packages have no quota owner, so only the global ledger counts them.
DO $$
DECLARE source record; action text; relations text;
BEGIN
  FOR source IN SELECT * FROM (VALUES
    ('protected_accounts','track_personal_quota','account','account_id'),
    ('protected_devices','track_personal_quota','account','account_id'),
    ('protected_device_bindings','track_personal_quota','account','account_id'),
    ('protected_archive_access','track_personal_quota','account','account_id'),
    ('protected_device_key_packages','track_personal_quota','account','account_id'),
    ('protected_deliveries','track_personal_quota','account_pair','sender'),
    ('protected_handle_identities','track_personal_quota','account','account_id'),
    ('protected_handle_archive_access','track_personal_quota','account','account_id'),
    ('protected_handle_key_packages','track_personal_quota','account','owner_account'),
    ('protected_ephemeral_link_grants','track_personal_quota','account','account_id'),
    ('protected_group_stages','track_group_quota','group_id','charge'),
    ('protected_group_tree_blocks','track_group_quota','group_id','charge'),
    ('protected_group_mls_members','track_group_quota','group_id','charge'),
    ('protected_group_archive_epochs','track_group_quota','group_id','charge'),
    ('protected_group_history_copies','track_group_quota','group_id','charge'),
    ('protected_used_key_packages',NULL,NULL,NULL),
    ('protected_handle_used_key_packages',NULL,NULL,NULL)
  ) AS charged(relation,ledger,first,second)
  LOOP
    FOREACH action IN ARRAY ARRAY['INSERT','UPDATE','DELETE'] LOOP
      relations:=CASE action
        WHEN 'INSERT' THEN 'REFERENCING NEW TABLE AS new_rows'
        WHEN 'DELETE' THEN 'REFERENCING OLD TABLE AS old_rows'
        ELSE 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows' END;
      EXECUTE format('CREATE TRIGGER content_usage_%s AFTER %s ON hash_talk.%I %s
        FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.track_statement_content_usage()',
        lower(action),action,source.relation,relations);
      IF source.ledger IS NOT NULL THEN
        EXECUTE format('CREATE TRIGGER quota_%s AFTER %s ON hash_talk.%I %s
          FOR EACH STATEMENT EXECUTE FUNCTION hash_talk.%I(%L,%L)',
          lower(action),action,source.relation,relations,source.ledger,source.first,source.second);
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

-- The totals that verify those ledgers include the same tables.
DO $$
DECLARE previous text;
BEGIN
  previous:=regexp_replace(pg_get_viewdef('hash_talk.account_quota_totals'::regclass,true),';[[:space:]]*$','');
  EXECUTE 'CREATE OR REPLACE VIEW hash_talk.account_quota_totals AS
    SELECT account_id,sum(used_bytes)::bigint AS used_bytes FROM (
      SELECT * FROM ('||previous||') existing
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_accounts
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_devices
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_device_bindings
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_archive_access
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_device_key_packages
      UNION ALL SELECT sender,sender_charge FROM hash_talk.protected_deliveries
      UNION ALL SELECT recipient,recipient_charge FROM hash_talk.protected_deliveries
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_handle_identities
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_handle_archive_access
      UNION ALL SELECT owner_account,charge FROM hash_talk.protected_handle_key_packages
      UNION ALL SELECT account_id,charge FROM hash_talk.protected_ephemeral_link_grants
    ) charged GROUP BY account_id';
  previous:=regexp_replace(pg_get_viewdef('hash_talk.group_quota_totals'::regclass,true),';[[:space:]]*$','');
  EXECUTE 'CREATE OR REPLACE VIEW hash_talk.group_quota_totals AS
    SELECT group_id,sum(text_bytes)::bigint AS text_bytes,
      sum(media_bytes)::bigint AS media_bytes,
      sum(accepted_media_bytes)::bigint AS accepted_media_bytes
    FROM (
      SELECT * FROM ('||previous||') existing
      UNION ALL SELECT group_id,charge,0,0 FROM hash_talk.protected_group_stages
      UNION ALL SELECT group_id,charge,0,0 FROM hash_talk.protected_group_tree_blocks
      UNION ALL SELECT group_id,charge,0,0 FROM hash_talk.protected_group_mls_members
      UNION ALL SELECT group_id,charge,0,0 FROM hash_talk.protected_group_archive_epochs
      UNION ALL SELECT group_id,charge,0,0 FROM hash_talk.protected_group_history_copies
    ) charged GROUP BY group_id';
END;
$$;
