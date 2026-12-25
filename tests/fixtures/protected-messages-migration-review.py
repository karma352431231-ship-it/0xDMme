"""Rehearses the 117→118 release review with its own checks, backup and restore.

Usage: predecessor | migrated | empty | backup <directory> | restore <directory>
Every database and value is synthetic; the restore replaces the schema in place
and in one transaction, exactly as the release does.
"""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'infra/staging'))
import deploy_engagement_backup as policy
import deploy_protected_messages as release
from deploy_backup_io import restore_transaction

source = urlparse(os.environ['HASH_TALK_DATABASE_URL'])
if not source.path.startswith('/hash_talk_test') or source.hostname != '127.0.0.1':
    raise RuntimeError('Only a local synthetic database is permitted.')
environment = dict(os.environ, PGHOST=source.hostname, PGPORT=str(source.port or 5432),
                   PGUSER=unquote(source.username or ''), PGPASSWORD=unquote(source.password or ''),
                   PGDATABASE=source.path[1:])
binary = Path(os.environ.get('HASH_TALK_TEST_POSTGRES_BIN', '/usr/bin'))


def execute(args, *, output=None, input_file=None):
    executable = binary / args[0]
    if not executable.is_file():
        executable = shutil.which(args[0])
    if not executable:
        raise RuntimeError('The PostgreSQL test client is unavailable.')
    return subprocess.run([str(executable), *args[1:]], env=environment, stdin=input_file,
                          stdout=output or subprocess.PIPE, stderr=subprocess.PIPE,
                          check=True, timeout=45).stdout


def verify(checks):
    for sql in checks:
        # A DO block answers with its command tag before the final value.
        if policy.scalar(execute, sql).splitlines()[-1:] != ['t']:
            raise RuntimeError('Release review check failed: ' + sql[:80])


def backup(work):
    excluded = policy.temporary_bytes(execute)
    dump = work / 'database.dump'
    execute(['pg_dump', '--format=custom', '--no-owner', '--no-acl', '--schema=hash_talk',
             *policy.dump_options(excluded), '--file=' + str(dump)])
    policy.record(work, excluded, hashlib.sha256(dump.read_bytes()).hexdigest())


def restore(work):
    dump = work / 'database.dump'
    checksum = hashlib.sha256(dump.read_bytes()).hexdigest()
    listing = execute(['pg_restore', '--list', str(dump)])
    sql = policy.restore_sql(work, checksum, listing=listing)
    for rollback in (True, False):
        restore_transaction(work, dump, execute, rollback=rollback, after_restore=sql)


action = sys.argv[1]
if action == 'predecessor':
    verify([release.ABSENT, release.stickers.COUNTER_CHECKS, release.stickers.GLOBAL_CHECK])
elif action == 'migrated':
    verify([release.SCHEMA_CHECK, release.COUNTER_CHECKS, release.GLOBAL_CHECK])
elif action == 'empty':
    verify([release.EMPTY])
elif action == 'backup':
    backup(Path(sys.argv[2]))
elif action == 'restore':
    restore(Path(sys.argv[2]))
else:
    raise RuntimeError('Unknown rehearsal step.')
