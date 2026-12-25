"""Reviewed 117→118 protected message storage.

Internal transition of deploy.py only. Migration 118 adds empty tables for the
protected message formats, with their usage and quota triggers, and widens the
status_recipients envelope check. Every old row, quota ledger and migration
checksum is preserved. The tables stay unused while the server switch is off.
Activation still needs the owner's --protected-messages command.
"""
import deploy_remote as base
import deploy_public_stickers as stickers

BEFORE = '00c09658832b6783c6154c8db631e61e300c3f1d'
REVIEWED = '67ee828a0cea39110ee352ae1ec9957e5b24b17a'
previous = stickers.previous
# State after 115; 116 and 117 only loosen checks of tables that already exist.
TABLES = stickers.TABLES + stickers.NEW_TABLES
# Table → (indexes, constraints, triggers). Six triggers feed the global ledger
# and a quota owner, three only the global ledger; the rest are charged through
# their parent. Named NOT NULL constraints are not counted.
SHAPE = {
    'protected_accounts': (1, 2, 6), 'protected_devices': (1, 2, 6),
    'protected_device_bindings': (1, 2, 6), 'protected_archive_access': (2, 2, 6),
    'protected_recovery_attempts': (1, 2, 0), 'protected_deliveries': (5, 6, 6),
    'protected_grants': (2, 3, 0), 'protected_device_key_packages': (1, 2, 6),
    'protected_used_key_packages': (1, 4, 3), 'protected_handle_identities': (1, 3, 6),
    'protected_handle_archive_access': (3, 3, 6), 'protected_handle_key_packages': (2, 3, 6),
    'protected_handle_used_key_packages': (2, 2, 3), 'protected_handle_link_grants': (2, 2, 0),
    'protected_group_stages': (4, 8, 6), 'protected_group_stage_parts': (1, 5, 0),
    'protected_group_tree_blocks': (1, 4, 6), 'protected_group_tree_stage_blocks': (2, 3, 0),
    'protected_group_mls_members': (3, 5, 6), 'protected_group_archive_epochs': (3, 4, 6),
    'protected_group_archive_pages': (1, 4, 0), 'protected_group_link_grants': (2, 2, 0),
    'protected_group_history_copies': (7, 12, 6), 'protected_group_history_parts': (1, 4, 0),
    'protected_ephemeral_link_grants': (2, 3, 6),
}
NEW_TABLES = tuple(SHAPE)
COUNTER_CHECKS = stickers.COUNTER_CHECKS.replace('tgrelid)=103', 'tgrelid)=120')
GLOBAL_CHECK = stickers.GLOBAL_CHECK.replace('sources<>103', 'sources<>120')
ABSENT = """SELECT NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='hash_talk' AND c.relname LIKE 'protected\\_%')
 AND EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='hash_talk.status_recipients'::regclass
   AND conname='status_recipients_envelope_check')"""
SCHEMA_CHECK = """SELECT
 (SELECT bool_and(
   (SELECT count(*)=s.indexes AND bool_and(indisvalid AND indisready) FROM pg_index WHERE indrelid=t.oid)
   AND (SELECT count(*)=s.constraints AND bool_and(convalidated) FROM pg_constraint
     WHERE conrelid=t.oid AND contype<>'n')
   AND (SELECT count(*)=s.triggers AND bool_and(tgenabled='O') IS NOT FALSE FROM pg_trigger
     WHERE tgrelid=t.oid AND NOT tgisinternal))
  FROM (VALUES """ + ','.join("('%s',%d,%d,%d)" % (name, *shape) for name, shape in SHAPE.items()) + """
  ) s(name,indexes,constraints,triggers)
  CROSS JOIN LATERAL (SELECT ('hash_talk.'||s.name)::regclass AS oid) t)
 AND (SELECT convalidated FROM pg_constraint WHERE conrelid='hash_talk.status_recipients'::regclass
   AND conname='status_recipients_versioned_envelope')
 AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='hash_talk.status_recipients'::regclass
   AND conname IN ('status_recipients_envelope_check','status_recipients_charge_check'))
 AND (SELECT indisvalid AND indisready AND indisunique FROM pg_index
   WHERE indexrelid='hash_talk.protected_handle_live_packet'::regclass)
 AND (SELECT count(*)=5 AND bool_and(tgenabled='O') FROM pg_trigger WHERE NOT tgisinternal
   AND (tgrelid,tgname) IN (('hash_talk.social_messages'::regclass,'remove_protected_handle_grants'),
     ('hash_talk.group_packets'::regclass,'protected_group_index_removal'),
     ('hash_talk.view_once_payloads'::regclass,'linked_once_removed'),
     ('hash_talk.group_view_once_deliveries'::regclass,'linked_group_once_removed'),
     ('hash_talk.status_recipients'::regclass,'linked_status_removed')))
 AND to_regprocedure('hash_talk.clear_protected_group_content(uuid)') IS NOT NULL
 AND pg_get_viewdef('hash_talk.account_quota_totals'::regclass) LIKE '%protected_deliveries%'
 AND pg_get_viewdef('hash_talk.group_quota_totals'::regclass) LIKE '%protected_group_stages%'"""
EMPTY = 'SELECT ' + ' AND '.join(
    'NOT EXISTS(SELECT 1 FROM hash_talk.' + name + ')' for name in NEW_TABLES)


def review(candidate, live):
    base.reviewed_database(candidate, live, {'before': BEFORE, 'reviewed': REVIEWED,
        'versions': 118, 'previous_versions': 117})
    base.verify_community_tables(TABLES)
    for unit in [base.UNIT, *previous.background.UNITS]:
        name = 'infra/staging/' + unit
        if base.digest(candidate / name) != base.digest(live / name):
            raise RuntimeError('Protected messages do not authorize web/worker unit changes.')
    sql = previous.search.directory.ranking.capacity
    for check in [ABSENT, stickers.COUNTER_CHECKS, stickers.GLOBAL_CHECK]:
        if sql.psql('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' + check + ';ROLLBACK') != b't':
            raise RuntimeError('Protected message predecessor schema or accounting differs.')


def snapshot():
    batches = previous.search.directory.ranking.batches
    small = tuple(name for name in TABLES if name not in batches.KEYS)
    result = previous.backups.database_snapshot(small, version_limit=118,
        include_reserved=True)
    result['tables'].update(batches.snapshot(previous.backups.node, previous.backups.URL_CHECK))
    return result


def verify_migration(candidate, before):
    after, versions = snapshot(), base.attachment_versions(candidate)
    if (before['versions'] != versions[:117] or after['versions'] != versions
            or before['tables'] != after['tables']):
        raise RuntimeError('Protected messages changed preserved rows, accounting or checksums.')
    base.verify_community_tables(TABLES + NEW_TABLES)
    sql = previous.search.directory.ranking.capacity
    if any(sql.psql(check) != b't' for check in [SCHEMA_CHECK, EMPTY, COUNTER_CHECKS, GLOBAL_CHECK]):
        raise RuntimeError('Protected message schema or capacity reconciliation failed.')


def activate(config, work, candidate, before_state):
    if config.get('protected_messages') is not True:
        raise RuntimeError('Protected messages require explicit --protected-messages approval.')
    background = previous.background
    background.verify_current(config)
    previous.search.directory.ranking.parts.require_workers()
    result = base.activate_database(config, work, candidate, {
        'before_state': before_state, 'review': review, 'snapshot': snapshot,
        'versions': 117, 'verify': verify_migration,
        'stop_existing': background.stop, 'resume_existing': background.start,
        'start': background.start,
    })
    result['protected_message_schema_versions'] = 118
    base.receipt(work, result)
    return result
