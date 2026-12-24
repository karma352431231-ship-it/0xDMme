export const groupIndexSchema = `
  ALTER TABLE openmls_pilot.group_history_copies
    ADD COLUMN proof_hash text CHECK(proof_hash ~ '^[a-f0-9]{64}$'),
    ADD COLUMN publisher_device uuid;

  CREATE FUNCTION openmls_pilot.clear_indexed_group_history() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    IF OLD.body IS NOT NULL AND NEW.body IS NULL AND OLD.body->>'version'='2' THEN
      DELETE FROM openmls_pilot.group_history_parts WHERE copy=NEW.id;
      UPDATE openmls_pilot.group_history_copies
        SET archive_id=NULL,proof=NULL,deleted_at=clock_timestamp(),charge=512
        WHERE id=NEW.id AND ready AND proof IS NOT NULL;
    END IF;
    RETURN NEW;
  END;
  $$;
  CREATE TRIGGER protected_group_index_removal
    AFTER UPDATE OF body ON hash_talk.group_packets
    FOR EACH ROW WHEN (OLD.body IS NOT NULL AND NEW.body IS NULL)
    EXECUTE FUNCTION openmls_pilot.clear_indexed_group_history();
`;
