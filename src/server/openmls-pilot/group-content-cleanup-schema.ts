/** Optional database cleanup capability consumed by the normal group retention owner. */
export const groupContentCleanupSchema = `
  CREATE FUNCTION hash_talk.clear_protected_group_content(scope uuid)
    RETURNS TABLE(changed boolean,pending boolean)
    LANGUAGE plpgsql AS $$
  DECLARE copies uuid[];
  BEGIN
    SELECT array_agg(id) INTO copies FROM (
      SELECT id FROM openmls_pilot.group_history_copies
      WHERE group_id=scope AND ready AND proof IS NOT NULL
      ORDER BY sequence LIMIT 8
    ) selected;
    changed:=coalesce(cardinality(copies),0)>0;
    DELETE FROM openmls_pilot.group_history_parts WHERE copy=ANY(copies);
    UPDATE openmls_pilot.group_history_copies
      SET archive_id=NULL,proof=NULL,deleted_at=clock_timestamp(),charge=512
      WHERE id=ANY(copies);
    DELETE FROM openmls_pilot.group_history_copies WHERE id IN (
      SELECT id FROM openmls_pilot.group_history_copies
      WHERE group_id=scope AND NOT ready ORDER BY expires_at LIMIT 8
    );

    DELETE FROM openmls_pilot.group_archive_pages WHERE (archive,position) IN (
      SELECT p.archive,p.position FROM openmls_pilot.group_archive_pages p
      JOIN openmls_pilot.group_archive_epochs e ON e.id=p.archive
      WHERE e.group_id=scope
      AND NOT EXISTS(SELECT 1 FROM openmls_pilot.group_history_copies c WHERE c.archive_id=e.id)
      ORDER BY p.archive,p.position LIMIT 16
    );
    DELETE FROM openmls_pilot.group_archive_epochs WHERE id IN (
      SELECT e.id FROM openmls_pilot.group_archive_epochs e WHERE group_id=scope
      AND NOT EXISTS(SELECT 1 FROM openmls_pilot.group_archive_pages p WHERE p.archive=e.id)
      AND NOT EXISTS(SELECT 1 FROM openmls_pilot.group_history_copies c WHERE c.archive_id=e.id)
      LIMIT 8
    );
    DELETE FROM openmls_pilot.group_stage_parts WHERE (stage,name,position) IN (
      SELECT p.stage,p.name,p.position FROM openmls_pilot.group_stage_parts p
      JOIN openmls_pilot.group_stages s ON s.id=p.stage
      WHERE s.group_id=scope ORDER BY p.stage,p.name,p.position LIMIT 32
    );
    DELETE FROM openmls_pilot.group_stages WHERE id IN (
      SELECT s.id FROM openmls_pilot.group_stages s WHERE group_id=scope
      AND NOT EXISTS(SELECT 1 FROM openmls_pilot.group_stage_parts p WHERE p.stage=s.id)
      LIMIT 8
    );
    DELETE FROM openmls_pilot.group_tree_blocks WHERE (group_id,hash) IN (
      SELECT b.group_id,b.hash FROM openmls_pilot.group_tree_blocks b WHERE b.group_id=scope
      AND NOT EXISTS(SELECT 1 FROM openmls_pilot.group_tree_stage_blocks r
        WHERE r.group_id=b.group_id AND r.hash=b.hash)
      LIMIT 32
    );

    SELECT EXISTS(SELECT 1 FROM openmls_pilot.group_history_copies
      WHERE group_id=scope AND (NOT ready OR proof IS NOT NULL))
      OR EXISTS(SELECT 1 FROM openmls_pilot.group_archive_epochs WHERE group_id=scope)
      OR EXISTS(SELECT 1 FROM openmls_pilot.group_stages WHERE group_id=scope)
      OR EXISTS(SELECT 1 FROM openmls_pilot.group_tree_blocks WHERE group_id=scope)
    INTO pending;
    RETURN NEXT;
  END;
  $$;
`;
