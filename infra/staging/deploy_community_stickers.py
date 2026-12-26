"""Reviewed 118 to 119 DM setting and community sticker packs.

Internal to deploy.py. Adds three empty tables with their usage triggers and
changes no existing table, row or checksum. Needs --community-stickers.
"""
import deploy_remote as base
import deploy_public_stickers as stickers

BEFORE = 'bfd344914c13a8e2fbf732a5e157ca9bbb36cfcb'
REVIEWED = '0000000000000000000000000000000000000000'
previous = stickers.previous
ranking = previous.search.directory.ranking
# State after 118. Its tables are named here, checked by a test against its own
# review, so that review stays out of the transported source budget.
TABLES = stickers.TABLES + stickers.NEW_TABLES + tuple('protected_' + name for name in """
    accounts devices device_bindings archive_access recovery_attempts deliveries grants
    device_key_packages used_key_packages handle_identities handle_archive_access
    handle_key_packages handle_used_key_packages handle_link_grants group_stages
    group_stage_parts group_tree_blocks group_tree_stage_blocks group_mls_members
    group_archive_epochs group_archive_pages group_link_grants group_history_copies
    group_history_parts ephemeral_link_grants
""".split())
# Table: (indexes, constraints without NOT NULL); three usage triggers each.
SHAPE = {'public_profile_dm_settings': (1, 4), 'community_stickers': (2, 4),
         'community_sticker_adds': (2, 3)}
NEW_TABLES = tuple(SHAPE)


def accounting(sources):
    return (stickers.COUNTER_CHECKS.replace('tgrelid)=103', 'tgrelid)=%d' % sources),
            stickers.GLOBAL_CHECK.replace('sources<>103', 'sources<>%d' % sources))


COUNTER_CHECKS, GLOBAL_CHECK = accounting(123)


def every(check):
    return 'SELECT ' + ' AND '.join(check % name for name in NEW_TABLES)


ABSENT = every("to_regclass('hash_talk.%s') IS NULL")
EMPTY = every('NOT EXISTS(SELECT 1 FROM hash_talk.%s)')
SCHEMA_CHECK = """SELECT
 (SELECT bool_and(
   (SELECT count(*)=s.indexes AND bool_and(indisvalid AND indisready) FROM pg_index WHERE indrelid=t.oid)
   AND (SELECT count(*)=s.constraints AND bool_and(convalidated) FROM pg_constraint
     WHERE conrelid=t.oid AND contype<>'n')
   AND (SELECT count(*)=3 AND bool_and(tgenabled='O'
       AND tgfoid='hash_talk.track_statement_content_usage()'::regprocedure)
     FROM pg_trigger WHERE tgrelid=t.oid AND NOT tgisinternal))
  FROM (VALUES """ + ','.join("('%s',%d,%d)" % (name, *shape) for name, shape in SHAPE.items()) + """
  ) s(name,indexes,constraints)
  CROSS JOIN LATERAL (SELECT ('hash_talk.'||s.name)::regclass AS oid) t)
 AND EXISTS(SELECT 1 FROM pg_constraint WHERE contype='f' AND confdeltype='c'
   AND conrelid='hash_talk.community_sticker_adds'::regclass
   AND confrelid='hash_talk.community_follows'::regclass)"""


def review(candidate, live):
    base.reviewed_database(candidate, live, {'before': BEFORE, 'reviewed': REVIEWED,
        'versions': 119, 'previous_versions': 118})
    base.verify_community_tables(TABLES)
    for unit in [base.UNIT, *previous.background.UNITS]:
        name = 'infra/staging/' + unit
        if base.digest(candidate / name) != base.digest(live / name):
            raise RuntimeError('Community stickers do not authorize web/worker unit changes.')
    sql = ranking.capacity
    for check in [ABSENT, *accounting(120)]:
        if sql.psql('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' + check + ';ROLLBACK') != b't':
            raise RuntimeError('Community sticker predecessor schema or accounting differs.')


def snapshot():
    batches = ranking.batches
    small = tuple(name for name in TABLES if name not in batches.KEYS)
    result = previous.backups.database_snapshot(small, version_limit=119,
        include_reserved=True)
    result['tables'].update(batches.snapshot(previous.backups.node, previous.backups.URL_CHECK))
    return result


def verify_migration(candidate, before):
    after, versions = snapshot(), base.attachment_versions(candidate)
    if (before['versions'] != versions[:118] or after['versions'] != versions
            or before['tables'] != after['tables']):
        raise RuntimeError('Community stickers changed preserved rows, accounting or checksums.')
    base.verify_community_tables(TABLES + NEW_TABLES)
    sql = ranking.capacity
    if any(sql.psql(check) != b't' for check in [SCHEMA_CHECK, EMPTY, COUNTER_CHECKS, GLOBAL_CHECK]):
        raise RuntimeError('Community sticker schema or capacity reconciliation failed.')


def activate(config, work, candidate, before_state):
    if config.get('community_stickers') is not True:
        raise RuntimeError('Community stickers require explicit --community-stickers approval.')
    background = previous.background
    background.verify_current(config)
    ranking.parts.require_workers()
    result = base.activate_database(config, work, candidate, {
        'before_state': before_state, 'review': review, 'snapshot': snapshot,
        'versions': 118, 'verify': verify_migration,
        'stop_existing': background.stop, 'resume_existing': background.start,
        'start': background.start,
    })
    result['community_sticker_schema_versions'] = 119
    base.receipt(work, result)
    return result
