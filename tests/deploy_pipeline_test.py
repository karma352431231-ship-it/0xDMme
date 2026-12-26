"""Release guards/rollback in temporary directories; no SSH or real restart."""

import io
import hashlib
import json
import os
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
from contextlib import ExitStack
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'infra/staging'))
import deploy
import deploy_remote as remote
import deploy_blocks45 as backups
import deploy_runtime as runtime
import deploy_database_code_review as reviewed_code
import deploy_reviewed_code as runtime_review
from deploy_review_fixtures import reviewed_runtime_lock


def manifest():
    return {'commit': 'a' * 40, 'branch': 'codex/example',
            'files': {'dist/web/app-' + 'b' * 16 + '.js': 'c' * 64},
            'script': '/app-' + 'b' * 16 + '.js',
            'archive_bytes': 10, 'archive_sha256': 'd' * 64}


class DeploymentTests(unittest.TestCase):
    def test_refactored_executor_owners_restore_before_the_coordinator_and_reject_tampering(self):
        source_root = Path(__file__).resolve().parents[1]
        files = {str(path.relative_to(source_root)): remote.digest(path)
                 for path in (source_root / 'infra/staging').glob('*.py')}
        code = deploy.executor_code({'files': files})
        restore = code.rsplit('print(json.dumps(sys.modules["deploy_remote"].execute()))', 1)[0]
        probe = '''
assert sys.modules['deploy_remote'].release_archive is sys.modules['deploy_archive']
assert sys.modules['deploy_remote'].artifacts is sys.modules['deploy_artifacts']
assert sys.modules['deploy_remote'].database_files is sys.modules['deploy_reviewed_code'].database_files
sys.modules['deploy_remote'].validate({'commit':'a'*40,'branch':'main',
 'files':{'dist/web/app-'+'b'*16+'.js':'c'*64}, 'script':'/app-'+'b'*16+'.js',
 'archive_bytes':1,'archive_sha256':'d'*64})
print('restored')
'''
        result = subprocess.run([sys.executable, '-c', restore + probe],
                                capture_output=True, check=True)
        self.assertEqual(result.stdout.strip(), b'restored')
        self.assertLess(len(code.encode()), 64 * 1024)
        for module in ['deploy_archive', 'deploy_reviewed_code', 'deploy_artifacts']:
            with self.subTest(module=module):
                altered = dict(files, **{'infra/staging/' + module + '.py': '0' * 64})
                with self.assertRaisesRegex(RuntimeError, 'changed after'):
                    deploy.executor_code({'files': altered})

    def test_source_comparison_uses_manifest_budget_and_keeps_backup_tree_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            source=root/'src';source.mkdir()
            expected={}
            for index in range(1100):
                name='fixture-'+str(index)+'.ts'
                (source/name).write_bytes(b'authored')
                expected['src/'+name]=b'authored'
            self.assertTrue(backups.matches_export(root,expected,source_only=True))
            with self.assertRaisesRegex(RuntimeError,'Reviewed tree budget'):
                backups.file_tree(source)
            with patch.object(remote, 'MAX_MANIFEST_BYTES', 1024):
                with self.assertRaisesRegex(RuntimeError, 'manifest byte budget'):
                    backups.matches_export(root,expected,source_only=True)
            (source/'one-more.ts').write_bytes(b'authored')
            with self.assertRaisesRegex(RuntimeError,'Reviewed tree budget'):
                backups.matches_export(root,expected,source_only=True)

    def test_stored_objects_outgrow_the_source_tree_budget_within_their_own_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            objects = Path(directory) / 'objects/content'; objects.mkdir(parents=True)
            for index in range(600):
                (objects / ('object-' + str(index))).write_bytes(b'opaque')
            with patch.object(remote, 'DATA', Path(directory)):
                self.assertEqual(len(backups.objects_snapshot()), 600)
                with patch.object(backups, 'MAX_OBJECT_FILES', 599):
                    with self.assertRaisesRegex(RuntimeError, 'Reviewed tree budget'):
                        backups.objects_snapshot()

    def test_executor_transport_handles_large_quoted_sources_without_oversized_shell_argument(self):
        names = ['deploy_sources', 'deploy_runtime', 'deploy_archive', 'deploy_reviewed_code', 'deploy_artifacts', 'deploy_remote', 'deploy_backup_io', 'deploy_engagement_backup', 'deploy_blocks45',
                 'deploy_request_limit', 'deploy_worker_layout', 'deploy_worker_readiness', 'deploy_background', 'deploy_worker_boot', 'deploy_profile_social',
                 'deploy_profile_description', 'deploy_group_links',
                 'deploy_post_tags', 'deploy_media_worker', 'deploy_social_controls', 'deploy_social_experience', 'deploy_discussion', 'deploy_mentions', 'deploy_message_changes', 'deploy_community_classification', 'deploy_public_upvotes', 'deploy_social_reactions', 'deploy_ranking_activity', 'deploy_chat_attachments', 'deploy_community_addresses', 'deploy_capacity_proxy', 'deploy_capacity_database', 'deploy_group_media_parts', 'deploy_snapshot_batches', 'deploy_account_rankings', 'deploy_profile_directory']
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); (root / 'infra/staging').mkdir(parents=True)
            config = {'files': {}, 'profile_directory': True, 'worker_boot': {'fixture': True}}
            # Stress all module sources independently of the mutually exclusive CLI modes.
            repetitions = 8100 // len(names)
            for name in names:
                path = root / 'infra/staging' / (name + '.py')
                source = ("# quoted '\" transport fixture\n" * repetitions)
                if name == 'deploy_remote': source += "def execute(): return {'restored': True}\n"
                path.write_text(source)
                config['files'][str(path.relative_to(root))] = remote.digest(path)
            with patch.object(deploy, 'ROOT', root):
                code = deploy.executor_code(config)
            result = subprocess.run([sys.executable, '-c', code], capture_output=True, check=True)
            self.assertEqual(json.loads(result.stdout), {'restored': True})
            self.assertLess(len(code.encode()), 64 * 1024)
            path.write_text('tampered after review')
            with patch.object(deploy, 'ROOT', root), self.assertRaisesRegex(RuntimeError, 'changed after'):
                deploy.executor_code(config)
            path.write_text('# oversized source\n' * 15000)
            config['files'][str(path.relative_to(root))] = remote.digest(path)
            with patch.object(deploy, 'ROOT', root), self.assertRaisesRegex(RuntimeError, 'source budget exceeded'):
                deploy.executor_code(config)

    def test_transition_diagnostics_classify_failures_without_private_details(self):
        for detail, category in [(b'statement timeout', 'statement-timeout'),
                                 (b'Read-only file system', 'read-only-filesystem')]:
            error = remote.subprocess.CalledProcessError(1, ['node', 'private-argument'],
                stderr=detail + b' private-sql private-password private-content')
            failure = remote.transition_failure('migration', error)
            self.assertEqual(failure, {'phase':'migration', 'type':'CalledProcessError',
                'timeout':False, 'exit_code':1, 'category':category})
            self.assertNotIn('private-', json.dumps(failure))

    def test_manifest_accepts_modular_growth_and_bounds_serialized_bytes(self):
        value = manifest()
        value['files'].update({'src/fixture-' + str(i) + '.ts': 'a' * 64 for i in range(2048)})
        remote.validate(value)
        encoded = len((json.dumps(value, indent=2) + '\n').encode())
        with patch.object(remote, 'MAX_MANIFEST_BYTES', encoded):
            remote.validate(value)
        with patch.object(remote, 'MAX_MANIFEST_BYTES', encoded - 1):
            with self.assertRaisesRegex(RuntimeError, 'manifest byte budget'):
                remote.validate(value)
        for invalid in [{}, [], None]:
            with self.assertRaisesRegex(RuntimeError, 'manifest files'):
                remote.validate(dict(value, files=invalid))

    def test_archive_accepts_many_small_files_within_expanded_byte_budget(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
            for index in range(4100):
                archive.addfile(tarfile.TarInfo('dist/file-' + str(index)))
        buffer.seek(0)
        with tempfile.TemporaryDirectory() as directory:
            with tarfile.open(fileobj=buffer) as archive:
                remote.extract(archive, Path(directory), ['dist'])
            self.assertEqual(len(list((Path(directory) / 'dist').iterdir())), 4100)

    def test_archive_counts_headers_and_padding_before_any_extraction(self):
        for sizes in [(0, 0, 0), (513,)]:
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
                for index, size in enumerate(sizes):
                    member = tarfile.TarInfo('dist/file-' + str(index))
                    member.size = size
                    archive.addfile(member, io.BytesIO(b'x' * size))
            buffer.seek(0)
            with tempfile.TemporaryDirectory() as directory:
                with tarfile.open(fileobj=buffer) as archive:
                    with patch.object(remote, 'MAX_RELEASE', 1024):
                        with self.assertRaisesRegex(RuntimeError, 'Extraction budget'):
                            remote.extract(archive, Path(directory), ['dist'])
                self.assertEqual(list(Path(directory).iterdir()), [])

    def test_manifest_rejects_escape_and_unbounded_input(self):
        for name in ['/etc/passwd', 'src/../../etc/passwd', '.local/access', 'data/history']:
            value = manifest()
            value['files'][name] = 'a' * 64
            with self.assertRaises(RuntimeError):
                remote.validate(value)
        value = manifest()
        value['archive_bytes'] = remote.MAX_ARCHIVE + 1
        with self.assertRaises(RuntimeError):
            remote.validate(value)

    def test_largest_archive_fits_the_deployment_input(self):
        # The archive travels base64-encoded beside the manifest in one input.
        encoded = -(-remote.MAX_ARCHIVE // 3) * 4
        self.assertGreaterEqual(remote.MAX_INPUT, encoded + 2 * remote.MAX_MANIFEST_BYTES)

    def test_ranking_source_entries_are_scoped_and_keep_byte_budgets(self):
        value = manifest()
        value['files'].update({'src/fixture-' + str(i) + '.ts': 'a' * 64 for i in range(511)})
        value['files'].update({path: 'a' * 64 for path in remote.RANKING_SOURCE_FILES})
        remote.validate(value)
        value['archive_bytes'] = remote.MAX_ARCHIVE + 1
        with self.assertRaisesRegex(RuntimeError, 'Archive budget'):
            remote.validate(value)

    def test_archive_rejects_traversal_links_and_devices_before_writing(self):
        for name, kind in [('dist/../../outside', tarfile.REGTYPE),
                           ('dist/link', tarfile.SYMTYPE),
                           ('dist/link', tarfile.LNKTYPE),
                           ('dist/device', tarfile.CHRTYPE)]:
            buffer = io.BytesIO()
            with tarfile.open(fileobj=buffer, mode='w') as archive:
                item = tarfile.TarInfo(name)
                item.type = kind
                item.linkname = '../../outside'
                archive.addfile(item)
            buffer.seek(0)
            with tempfile.TemporaryDirectory() as directory:
                with tarfile.open(fileobj=buffer) as archive:
                    with self.assertRaises(RuntimeError):
                        remote.extract(archive, Path(directory), ['dist'])
                self.assertEqual(list(Path(directory).iterdir()), [])

    def test_archive_duplicate_member_is_rejected(self):
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w') as archive:
            archive.addfile(tarfile.TarInfo('dist/file'))
            archive.addfile(tarfile.TarInfo('dist/file'))
        buffer.seek(0)
        with tempfile.TemporaryDirectory() as directory:
            with tarfile.open(fileobj=buffer) as archive:
                with self.assertRaises(RuntimeError):
                    remote.extract(archive, Path(directory), ['dist'])

    def ci_run(self, **changes):
        return dict(id=1, head_sha='a' * 40, head_branch='codex/example', event='push',
                    path='.github/workflows/check.yml', status='completed', conclusion='success',
                    head_repository={'full_name': 'karma352431231-ship-it/0xDMme'},
                    html_url='https://github.com/example/run', **changes)

    def test_ci_requires_latest_exact_revision_branch_workflow_and_repository(self):
        valid = self.ci_run()
        self.assertEqual(deploy.require_ci({'workflow_runs': [valid]}, 'a' * 40,
                                          'codex/example'), valid['html_url'])
        principal = dict(valid, head_branch='main')
        self.assertEqual(deploy.require_ci({'workflow_runs': [principal]}, 'a' * 40,
                                          'main'), valid['html_url'])
        for field, value in [('head_sha', 'b' * 40), ('head_branch', 'main'),
                             ('event', 'pull_request'), ('path', 'unrelated.yml'),
                             ('status', 'in_progress'), ('conclusion', 'failure'),
                             ('head_repository', {'full_name': 'someone/else'})]:
            bad = dict(valid, id=2)
            bad[field] = value
            with self.assertRaises(RuntimeError):
                deploy.require_ci({'workflow_runs': [valid, bad]}, 'a' * 40, 'codex/example')

    def test_manual_task_ci_keeps_exact_commit_guards_and_main_push_policy(self):
        valid = dict(self.ci_run(), event='workflow_dispatch')
        self.assertEqual(deploy.require_ci({'workflow_runs': [valid]}, 'a' * 40,
                                          'codex/example'), valid['html_url'])
        for field, value in [('head_sha', 'b' * 40), ('head_branch', 'codex/other'),
                             ('path', 'unrelated.yml'), ('status', 'in_progress'),
                             ('conclusion', 'failure'), ('event', 'pull_request'),
                             ('head_repository', {'full_name': 'someone/else'})]:
            bad = dict(valid, id=2)
            bad[field] = value
            with self.assertRaises(RuntimeError):
                deploy.require_ci({'workflow_runs': [valid, bad]}, 'a' * 40, 'codex/example')
        with self.assertRaises(RuntimeError):
            deploy.require_ci({'workflow_runs': [dict(valid, head_branch='main')]},
                              'a' * 40, 'main')

    def test_main_release_keeps_explicit_branch_and_manifest_guards(self):
        for branch in ['main', 'codex/example']:
            self.assertTrue(remote.valid_release_branch(branch))
            remote.validate(dict(manifest(), branch=branch))
        for branch in ['master', 'main/other', 'feature/example', '../main', None]:
            self.assertFalse(remote.valid_release_branch(branch))
            with self.assertRaisesRegex(RuntimeError, 'Invalid branch'):
                remote.validate(dict(manifest(), branch=branch))

    def runtime(self, path):
        (path / 'src/server/database/migrations').mkdir(parents=True)
        (path / 'src/server/database/index.ts').write_text('migration executor')
        (path / 'src/server/database/migrations/001.sql').write_text('existing SQL')
        (path / 'package-lock.json').write_text('same dependency lock')
        (path / '.nvmrc').write_text('24.14.0')
        (path / 'package.json').write_text(json.dumps({'dependencies': {'pg': '8.23.1'},
                                                      'engines': {'node': '>=24.14.0 <25'}}))

    def test_migrations_and_dependencies_require_separate_review(self):
        for changed in ['src/server/database/migrations/001.sql', 'src/server/database/index.ts',
                        'package-lock.json', '.nvmrc']:
            with tempfile.TemporaryDirectory() as directory:
                old, new = Path(directory) / 'old', Path(directory) / 'new'
                self.runtime(old)
                self.runtime(new)
                (new / changed).write_text('changed')
                # index.ts now has a pinned review; an unmatched Git export must still refuse.
                with (patch.object(backups, 'git_export', return_value={}),
                      self.assertRaises(RuntimeError)):
                    remote.compatibility(new, old)

    def test_scripts_change_does_not_install_dependencies(self):
        with tempfile.TemporaryDirectory() as directory:
            old, new = Path(directory) / 'old', Path(directory) / 'new'
            self.runtime(old)
            self.runtime(new)
            package = json.loads((new / 'package.json').read_text())
            package['scripts'] = {'deploy:staging': 'python3 deployment'}
            (new / 'package.json').write_text(json.dumps(package))
            with patch.object(remote, 'run', return_value=b'v24.14.0') as command:
                remote.compatibility(new, old)
            self.assertEqual(command.call_args.args[0], ['/usr/bin/node', '--version'])

    def reviewed_probe_locks(self):
        # Reconstruct only from the immutable reviewed fixture. Current mobile
        # dependencies cannot redefine this historical deployment authorization.
        current_lock = json.loads(reviewed_runtime_lock())
        # QR belongs to a later local feature, outside this historical exception.
        # Its removal reconstructs the old exact lock; pinned hashes still guard
        # against any other unreviewed change. This does not approve QR deploys.
        current_lock['packages']['']['dependencies'].pop('qr')
        current_lock['packages'].pop('node_modules/qr')
        # Block 10 is also outside this historical authorization. Remove only
        # its known additions; exact historical hashes below still reject any
        # hidden change. No deployment guard or approved lock hash is changed.
        current_lock['packages']['']['dependencies'].pop('web-push')
        current_lock['packages']['']['devDependencies'].pop('@types/web-push')
        for name in ['@types/web-push', 'web-push', 'agent-base', 'asn1.js',
                     'bn.js', 'buffer-equal-constant-time', 'ecdsa-sig-formatter',
                     'http_ece', 'https-proxy-agent', 'jwa', 'jws',
                     'minimalistic-assert', 'safer-buffer']:
            current_lock['packages'].pop('node_modules/' + name)
        for name in ['debug', 'inherits', 'minimist', 'ms', 'safe-buffer']:
            entry = current_lock['packages']['node_modules/' + name]
            restored = {}
            for field, value in entry.items():
                restored[field] = value
                if field == 'integrity':
                    restored['dev'] = True
            current_lock['packages']['node_modules/' + name] = restored
        current = (json.dumps(current_lock, indent=2, ensure_ascii=False) + '\n').encode()
        previous = json.loads(current)
        previous['packages']['']['devDependencies'].pop('libsodium-wrappers')
        for name in ['libsodium', 'libsodium-wrappers']:
            previous['packages'].pop('node_modules/' + name)
        return ((json.dumps(previous, indent=2, ensure_ascii=False) + '\n').encode(), current)

    def test_reviewed_probe_lock_transition_and_reverse_reuse_runtime(self):
        before, after = self.reviewed_probe_locks()
        self.assertEqual({remote.hashlib.sha256(blob).hexdigest() for blob in [before, after]},
                         set(runtime_review.PHANTOM_PROBE_LOCKFILES))
        for old_bytes, new_bytes in [(before, after), (after, before)]:
            with tempfile.TemporaryDirectory() as directory:
                old, new = Path(directory) / 'old', Path(directory) / 'new'
                self.runtime(old)
                self.runtime(new)
                (old / 'package-lock.json').write_bytes(old_bytes)
                (new / 'package-lock.json').write_bytes(new_bytes)
                with patch.object(remote, 'run', return_value=b'v24.14.0') as command:
                    remote.compatibility(new, old)
                command.assert_called_once_with(['/usr/bin/node', '--version'])

    def test_probe_exception_rejects_unreviewed_dev_and_runtime_locks(self):
        before, after = self.reviewed_probe_locks()
        for entry in ['node_modules/libsodium', 'node_modules/pg']:
            changed = json.loads(after)
            changed['packages'][entry]['version'] = 'unreviewed'
            with tempfile.TemporaryDirectory() as directory:
                old, new = Path(directory) / 'old', Path(directory) / 'new'
                self.runtime(old)
                self.runtime(new)
                (old / 'package-lock.json').write_bytes(before)
                (new / 'package-lock.json').write_text(json.dumps(changed))
                with patch.object(remote, 'run') as command:
                    with self.assertRaises(RuntimeError):
                        remote.compatibility(new, old)
                command.assert_not_called()

    def test_probe_exception_keeps_database_node_and_runtime_contract_guards(self):
        before, after = self.reviewed_probe_locks()
        for changed in ['src/server/database/index.ts', '.nvmrc', 'package.json']:
            with tempfile.TemporaryDirectory() as directory:
                old, new = Path(directory) / 'old', Path(directory) / 'new'
                self.runtime(old)
                self.runtime(new)
                (old / 'package-lock.json').write_bytes(before)
                (new / 'package-lock.json').write_bytes(after)
                if changed == 'package.json':
                    package = json.loads((new / changed).read_text())
                    package['dependencies']['pg'] = 'unreviewed'
                    (new / changed).write_text(json.dumps(package))
                else:
                    (new / changed).write_text('unreviewed')
                with (patch.object(remote, 'run') as command,
                      patch.object(backups, 'git_export', return_value={})):
                    with self.assertRaises(RuntimeError):
                        remote.compatibility(new, old)
                command.assert_not_called()

    def test_installed_node_uses_approved_range_and_never_updates_system(self):
        with tempfile.TemporaryDirectory() as directory:
            old, new = Path(directory) / 'old', Path(directory) / 'new'
            self.runtime(old)
            self.runtime(new)
            for version in [b'v24.14.0', b'v24.18.1']:
                with patch.object(remote, 'run', return_value=version) as command:
                    remote.compatibility(new, old)
                command.assert_called_once_with(['/usr/bin/node', '--version'])
            for version in [b'v24.13.9', b'v25.0.0', b'v24.18.1-preview', b'unverified']:
                with patch.object(remote, 'run', return_value=version):
                    with self.assertRaises(RuntimeError):
                        remote.compatibility(new, old)

    def exchange_fixture(self, directory):
        base = Path(directory)
        (base / 'release').mkdir()
        (base / 'release/version').write_text('old')
        candidate = base / 'candidate'
        candidate.mkdir()
        (candidate / 'version').write_text('new')
        sentinel = base / 'other-project'
        sentinel.write_text('preserve this')
        return base, candidate, base / 'previous', sentinel

    def test_success_restarts_only_own_unit_and_keeps_previous(self):
        with tempfile.TemporaryDirectory() as directory:
            base, candidate, previous, sentinel = self.exchange_fixture(directory)
            with patch.object(remote, 'DATA', base), patch.object(remote, 'run') as command:
                remote.exchange(candidate, previous, lambda: None)
            command.assert_called_once_with(['systemctl', 'restart', '0xdmme-test.service'])
            self.assertEqual((base / 'release/version').read_text(), 'new')
            self.assertEqual((previous / 'version').read_text(), 'old')
            self.assertEqual(sentinel.read_text(), 'preserve this')

    def test_failed_health_or_preservation_restores_files_and_own_service(self):
        with tempfile.TemporaryDirectory() as directory:
            base, candidate, previous, sentinel = self.exchange_fixture(directory)
            def fail():
                raise RuntimeError('health/preservation failure')
            with (patch.object(remote, 'DATA', base), patch.object(remote, 'run') as command,
                  patch.object(remote, 'wait_ready') as ready):
                with self.assertRaises(remote.ActivationFailed) as error:
                    remote.exchange(candidate, previous, fail)
            self.assertTrue(error.exception.rollback_verified)
            self.assertEqual([c.args[0] for c in command.call_args_list],
                             [['systemctl', 'restart', '0xdmme-test.service'],
                              ['systemctl', 'reset-failed', '0xdmme-test.service'],
                              ['systemctl', 'restart', '0xdmme-test.service']])
            ready.assert_called_once()
            self.assertEqual((base / 'release/version').read_text(), 'old')
            self.assertEqual(sentinel.read_text(), 'preserve this')

    def test_failed_rollback_is_never_reported_as_verified(self):
        def fail():
            raise RuntimeError('verification failed')
        with tempfile.TemporaryDirectory() as directory:
            base, candidate, previous, _ = self.exchange_fixture(directory)
            with patch.object(remote, 'DATA', base), patch.object(remote, 'run'), \
                    patch.object(remote, 'wait_ready', side_effect=RuntimeError('not ready')):
                with self.assertRaises(remote.ActivationFailed) as error:
                    remote.exchange(candidate, previous, fail)
            self.assertFalse(error.exception.rollback_verified)

    def test_preflight_failure_never_prepares_or_restarts(self):
        with patch.object(remote, 'preflight', side_effect=RuntimeError('existing project changed')), \
                patch.object(remote, 'prepare') as prepare, patch.object(remote, 'exchange') as exchange:
            with self.assertRaises(RuntimeError):
                remote.activate(manifest(), Path('/unused'))
        prepare.assert_not_called()
        exchange.assert_not_called()

    def test_readiness_accepts_slow_start_and_checks_assets_only_after_ready(self):
        clock = {'seconds':0}
        def sleep(seconds): clock['seconds'] += seconds
        def healthy(files=None):
            if clock['seconds'] < 16: raise RuntimeError('starting')
        with (patch.object(remote.time,'monotonic',side_effect=lambda:clock['seconds']),
              patch.object(remote.time,'sleep',side_effect=sleep),
              patch.object(remote,'healthy',side_effect=healthy) as check):
            remote.wait_ready({'dist/web/asset':'digest'})
        self.assertEqual(clock['seconds'],16)
        self.assertEqual([c.args for c in check.call_args_list if c.args],
                         [({'dist/web/asset':'digest'},)])

    def test_readiness_stops_at_deadline_and_asset_mismatch_is_not_retried(self):
        clock = {'seconds':0}
        def sleep(seconds): clock['seconds'] += seconds
        with (patch.object(remote.time,'monotonic',side_effect=lambda:clock['seconds']),
              patch.object(remote.time,'sleep',side_effect=sleep),
              patch.object(remote,'healthy',side_effect=RuntimeError('starting'))):
            with self.assertRaises(RuntimeError):remote.wait_ready({'dist/web/asset':'digest'})
        self.assertEqual(clock['seconds'],60)
        with patch.object(remote,'healthy',side_effect=[None,RuntimeError('asset mismatch')]) as check:
            with self.assertRaisesRegex(RuntimeError,'asset mismatch'):
                remote.wait_ready({'dist/web/asset':'digest'})
        self.assertEqual(check.call_count,2)

    def test_interrupted_attempt_is_not_retried(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            (work / 'result.json').write_text('{"status":"activating"}')
            with patch.object(remote, 'preflight', return_value={}), patch.object(remote, 'prepare') as prepare:
                with self.assertRaises(RuntimeError):
                    remote.activate(manifest(), work)
            prepare.assert_not_called()

    def test_pruning_keeps_current_rollback_and_leaves_unmanaged_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            current = base / ('deployment-' + 'a' * 40)
            current.mkdir()
            older = base / ('deployment-' + 'b' * 40)
            older.mkdir()
            (older / 'build.tar.gz').write_bytes(b'old artifact')
            (older / 'result.json').write_text(json.dumps({'status': 'published', 'commit': 'b' * 40}))
            (older / 'previous').mkdir()
            (older / 'previous/package.json').write_text('{}')
            sentinel = base / 'other-project'
            sentinel.mkdir()
            (sentinel / 'data').write_text('preserved')
            interrupted = base / ('deployment-' + 'c' * 40)
            interrupted.mkdir()
            (interrupted / 'result.json').write_text('{"status":"activating"}')
            protected = base / ('deployment-' + 'd'*40)
            protected.mkdir()
            (protected/'database.dump').write_bytes(b'private backup')
            (protected/'result.json').write_text(json.dumps({'status':'published','commit':'d'*40,'private_backup_retained':True}))
            with patch.object(remote, 'DATA', base):
                remote.prune_completed(current)
            self.assertEqual((protected/'database.dump').read_bytes(),b'private backup')
            self.assertTrue(current.is_dir())
            self.assertFalse(older.exists())
            self.assertEqual((sentinel / 'data').read_text(), 'preserved')
            self.assertTrue(interrupted.is_dir())

    def test_qr_lock_is_outside_historical_probe_deploy_authorization(self):
        _, reviewed = self.reviewed_probe_locks()
        candidate = (deploy.ROOT / 'package-lock.json').read_bytes()
        with tempfile.TemporaryDirectory() as directory:
            old, new = Path(directory) / 'old', Path(directory) / 'new'
            self.runtime(old)
            self.runtime(new)
            (old / 'package-lock.json').write_bytes(reviewed)
            (new / 'package-lock.json').write_bytes(candidate)
            with patch.object(remote, 'run') as command:
                with self.assertRaises(RuntimeError):
                    remote.compatibility(new, old)
            command.assert_not_called()

    def test_web_push_lock_is_outside_historical_probe_authorization(self):
        _, reviewed = self.reviewed_probe_locks()
        candidate = json.loads((deploy.ROOT / 'package-lock.json').read_bytes())
        candidate['packages']['']['dependencies'].pop('qr')
        candidate['packages'].pop('node_modules/qr')
        with tempfile.TemporaryDirectory() as directory:
            old, new = Path(directory) / 'old', Path(directory) / 'new'
            self.runtime(old)
            self.runtime(new)
            (old / 'package-lock.json').write_bytes(reviewed)
            (new / 'package-lock.json').write_text(json.dumps(candidate))
            with patch.object(remote, 'run') as command:
                with self.assertRaises(RuntimeError):
                    remote.compatibility(new, old)
            command.assert_not_called()

    def test_real_git_build_preserves_sources_and_reuses_verified_cache(self):
        # Build a clean synthetic Git snapshot of the candidate sources. Never
        # commit the user's checkout or bypass prepare's exact-lock protection.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'source'
            root.mkdir()
            files = subprocess.check_output(['git', 'ls-files', '-co', '--exclude-standard', '-z'], cwd=deploy.ROOT).split(b'\0')
            deleted = set(subprocess.check_output(['git', 'ls-files', '--deleted', '-z'], cwd=deploy.ROOT).split(b'\0'))
            for raw in files:
                if not raw or raw in deleted:
                    continue
                relative = Path(os.fsdecode(raw))
                target = root / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(deploy.ROOT / relative, target)
            # Source-file splits must survive preparation and the verified cache,
            # including manifests larger than the old 128 KiB cache allowance.
            styles = root / 'src/client/fixture-styles'
            styles.mkdir()
            for index in range(300):
                (styles / ('area-' + str(index) + '-modular-source-fixture.css')).write_text('/* synthetic */\n')
            subprocess.check_call(['git', 'init', '--quiet'], cwd=root)
            subprocess.check_call(['git', 'add', '.'], cwd=root)
            subprocess.check_call(['git', '-c', 'user.name=Test fixture', '-c',
                                   'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Synthetic release candidate'], cwd=root)
            revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
            (root / 'node_modules').symlink_to(deploy.ROOT / 'node_modules', target_is_directory=True)
            original_run = deploy.run
            with (patch.object(deploy, 'LOCAL', Path(directory) / 'artifacts'),
                  patch.object(deploy, 'ROOT', root),
                  patch.object(deploy, 'run', side_effect=lambda args, cwd=root, **options: original_run(args, cwd=cwd, **options))):
                prepared, archive_path = deploy.prepare(revision, 'codex/test')
                self.assertGreater(len(prepared['files']), 1024)
                self.assertGreater((archive_path.parent / 'manifest.json').stat().st_size, 128 * 1024)
                self.assertLessEqual(archive_path.stat().st_size, remote.MAX_ARCHIVE)
                for name in ['openmls-pilot.js', 'openmls-pilot.wasm', 'openmls-0.10.0-rc.2-notices.txt']:
                    self.assertTrue('dist/web/' + name in prepared['files'], name)
                self.assertEqual(len(prepared['source_parts']), 18)
                self.assertEqual(len([n for n in prepared['files'] if n in deploy.public_sources.PARTS]),18)
                with patch.object(deploy.shutil, 'copytree', side_effect=AssertionError('cache rebuilt')):
                    cached, cached_path = deploy.prepare(revision, 'codex/test')
                    self.assertEqual(cached, prepared)
                    self.assertEqual(cached_path, archive_path)
                with tarfile.open(archive_path) as archive:
                    names = archive.getnames()
                    self.assertTrue(all(n == 'dist' or n.startswith('dist/') for n in names))
                    source = next(n for n in names if '/source-' in n and n.endswith('.tar.gz'))
                    with tarfile.open(fileobj=io.BytesIO(archive.extractfile(source).read())) as corresponding:
                        entries = corresponding.getnames()
                        self.assertTrue(any(n.startswith('node_modules/qr/src/') for n in entries))
                        self.assertTrue(any(n.startswith('node_modules/@scure/base/') for n in entries))
                        self.assertTrue(any(n.startswith('node_modules/@wallet-standard/app/') for n in entries))
                        self.assertTrue(any(n.startswith('node_modules/@matrix-org/matrix-sdk-crypto-wasm/') for n in entries))
                        self.assertIn('src/client/emoji/index.ts', entries)
                        self.assertIn('src/tools/frontend-emoji.ts', entries)
                        self.assertIn('vendor/emoji/LICENSE-GRAPHICS.txt', entries)
                        self.assertFalse(any(n.startswith(('.local/', 'src/server/', '.git/')) for n in entries))
                    emoji = 'dist/web/emoji-d7a2c1166a29ac85.json.gz'
                    self.assertIn(emoji, names)
                    self.assertLessEqual(archive.getmember(emoji).size, 2 * 1024 * 1024)
                    self.assertEqual(len([n for n in names if '/matrix-crypto-18.9.0-source-' in n and n.endswith('.bin')]), 0)

                original_archive=archive_path.read_bytes()
                archive_path.write_bytes(b'corrupt cache')
                with self.assertRaisesRegex(RuntimeError,'Cached build commit/archive mismatch'):
                    deploy.prepare(revision,'codex/test')
                archive_path.write_bytes(original_archive)
                (root / 'package-lock.json').write_text('unreviewed working tree')
                with self.assertRaisesRegex(RuntimeError, 'Development lockfile differs'):
                    deploy.prepare(revision, 'codex/test')

    def test_build_without_the_message_protection_library_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            web = Path(directory)
            (web / 'openmls-pilot.js').write_text('synthetic')
            (web / 'openmls-0.10.0-rc.2-notices.txt').write_text('synthetic')
            (web / 'openmls-0.10.0-rc.2-sources-0123456789abcdef.tar.gz').write_text('synthetic')
            with self.assertRaisesRegex(RuntimeError, 'Message protection library absent'):
                deploy.require_message_protection(web)
            (web / 'openmls-pilot.wasm').write_text('synthetic')
            deploy.require_message_protection(web)

    def test_already_active_version_does_not_restart_or_upload(self):
        value = manifest()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            path = base / 'release/dist/web' / value['script'][1:]
            path.parent.mkdir(parents=True)
            path.write_text('current public code')
            value['files']['dist/web' + value['script']] = remote.digest(path)
            work = base / ('deployment-' + value['commit'])
            work.mkdir()
            (work / 'result.json').write_text(json.dumps({'status': 'published', 'commit': value['commit']}))
            stdin = SimpleNamespace(buffer=io.BytesIO(json.dumps(value).encode()))
            with (patch.object(remote, 'DATA', base), patch.object(remote, 'preflight'),
                  patch.object(remote, 'healthy') as healthy, patch.object(remote, 'run') as command,
                  patch.object(remote.sys, 'stdin', stdin), patch.object(remote.sys, 'argv', ['code', 'check'])):
                result = remote.main()
            self.assertTrue(result['already_active'])
            healthy.assert_called_once_with(value['files'])
            command.assert_not_called()

    def test_modified_executor_is_rejected_before_ssh(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / 'infra/staging/deploy_remote.py'
            script.parent.mkdir(parents=True)
            script.write_text('modified executor')
            (script.parent/'deploy_sources.py').write_text('source reconstruction')
            value = manifest()
            value['files']['infra/staging/deploy_remote.py'] = 'a' * 64
            with patch.object(deploy, 'ROOT', root), patch.object(deploy.subprocess, 'run') as command:
                with self.assertRaises(RuntimeError):
                    deploy.remote('check', value, 'root@example.test')
            command.assert_not_called()

    def test_public_verification_uses_matching_hash_or_checks_full_content(self):
        expected=remote.hashlib.sha256(b'public').hexdigest()
        with patch.object(remote,'run',return_value=b'\n304') as command:
            self.assertIsNone(remote.fetch('/asset.bin',expected))
            self.assertIn('If-None-Match: "'+expected+'"',command.call_args.args[0])
        for path,limit in [('/matrix-crypto-18.9.0.wasm',8*1024*1024),
                           ('/source-'+'a'*16+'.tar.gz',remote.MAX_RELEASE),
                           ('/app-'+'a'*16+'.js',3 * 1024 * 1024),
                           ('/source-invalid.tar.gz',2*1024*1024),
                           ('/asset.bin',2*1024*1024)]:
            with patch.object(remote,'run',return_value=b'public\n200') as command:
                self.assertEqual(remote.fetch(path,expected),b'public')
                args=command.call_args.args[0]
                self.assertEqual(args[args.index('--max-filesize')+1],str(limit))
        source = '/source-' + 'a' * 16 + '.tar.gz'
        content = b'x' * (2 * 1024 * 1024 + 1)
        with patch.object(remote, 'run', return_value=content + b'\n200') as command:
            self.assertEqual(remote.fetch(source, expected), content)
            args = command.call_args.args[0]
            self.assertEqual(args[args.index('--max-filesize')+1], str(remote.MAX_RELEASE))
        with patch.object(remote, 'run', return_value=content + b'\n200'), self.assertRaises(RuntimeError):
            remote.fetch('/asset.bin', expected)
        for body in [b'payload\n304',b'payload\n206',b'no status']:
            with patch.object(remote,'run',return_value=body),self.assertRaises(RuntimeError):
                remote.fetch('/asset.bin',expected)
        value={'dist/web/asset.bin':expected}
        for result in [None,b'public',b'changed']:
            with patch.object(remote,'fetch',side_effect=[b'{"status":"ok"}',result]),patch.object(remote.time,'sleep'):
                if result==b'changed':
                    with self.assertRaises(RuntimeError):remote.healthy(value)
                else: remote.healthy(value)

    def test_local_artifact_budget_fails_before_exporting_or_building(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            for number in range(16):
                (base / f'{number:040x}').mkdir()
            with patch.object(deploy, 'LOCAL', base), patch.object(deploy, 'run') as command:
                with self.assertRaises(RuntimeError):
                    deploy.prepare('f' * 40, 'codex/test')
            command.assert_not_called()
            self.assertFalse((base / ('f' * 40)).exists())


class AttachmentDeploymentTests(unittest.TestCase):
    count = 16
    previous_count = None
    before_key = 'ATTACHMENT_BEFORE'
    reviewed_key = 'ATTACHMENT_REVIEWED'
    review_name = 'attachment_review'
    snapshot_name = 'attachment_snapshot'
    verify_name = 'verify_attachment_migration'
    activate_name = 'activate_attachments'
    table_name = 'message_attachments'

    def migrations(self, root):
        directory = root / 'src/server/database/migrations'
        directory.mkdir(parents=True)
        for number in range(1, self.count + 1):
            (directory / ('%03d.sql' % number)).write_text('fixture%d' % number)

    def test_only_exact_reviewed_sources_and_predecessor_allow_migration(self):
        with tempfile.TemporaryDirectory() as directory:
            old, new = Path(directory) / 'old', Path(directory) / 'new'
            self.migrations(new)
            previous = {'src/main.ts':b'old', 'package.json':b'{}',
                        'package-lock.json':b'lock', '.nvmrc':b'24.14.0'}
            incoming = dict(previous, **{'src/main.ts':b'reviewed'})
            for path in (new / 'src/server/database/migrations').iterdir():
                name = str(path.relative_to(new))
                incoming[name] = path.read_bytes()
                if int(path.name[:3]) <= (self.previous_count or self.count - 1): previous[name] = path.read_bytes()
            for root, files in [(old, previous), (new, incoming)]:
                for name, data in files.items():
                    path = root / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(data)
            exports = {getattr(remote,self.before_key):previous, getattr(remote,self.reviewed_key):incoming}
            review = getattr(remote,self.review_name)
            with patch.object(backups, 'git_export', side_effect=lambda r:exports[r]):
                review(new, old)
                remote.database_review(new, old)
                for root, name in [(old, 'src/main.ts'), (new, 'src/main.ts'),
                                   (new, 'src/server/database/migrations/001.sql'),
                                   (new, 'src/server/database/migrations/%03d.sql' % self.count),
                                   (new, 'package-lock.json')]:
                    path = root / name; value = path.read_bytes(); path.write_bytes(b'unreviewed')
                    with self.assertRaises(RuntimeError): review(new, old)
                    path.write_bytes(value)
                (new / ('src/server/database/migrations/%03d.sql' % (self.count + 1))).write_text('unreviewed')
                with self.assertRaises(RuntimeError): review(new, old)

    def test_migration_checksums_existing_data_and_ledger_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory); self.migrations(candidate)
            versions = remote.attachment_versions(candidate)
            before = {'versions':versions[:-1], 'tables':{'message_packets':'preserved','content_usage':'preserved'}}
            after = dict(before, versions=versions)
            verify = getattr(remote,self.verify_name)
            with patch.object(remote, self.snapshot_name, return_value=after), patch.object(backups, 'pg', return_value=b't') as pg:
                verify(candidate, before)
                sql = pg.call_args.args[0][-1]
                self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.' + self.table_name + ')', sql)
                self.assertIn('sum(charge) FROM hash_talk.message_packets', sql)
                if self.count == 17:
                    self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.message_packets WHERE personal_collected)',sql)
                    self.assertIn('sum(charge) FROM hash_talk.personal_removals',sql)
            for invalid in [dict(after,tables={}), dict(after,versions=versions[:-1])]:
                with patch.object(remote, self.snapshot_name, return_value=invalid), self.assertRaises(RuntimeError):
                    verify(candidate, before)
            with patch.object(remote, self.snapshot_name, return_value=after), patch.object(backups, 'pg', return_value=b'f'), self.assertRaises(RuntimeError):
                verify(candidate, before)
            with patch.object(backups, 'database_snapshot') as snapshot:
                getattr(remote,self.snapshot_name)()
                if self.count == 18:
                    snapshot.assert_called_once_with(remote.DAILY_TABLES,
                        omit_columns={'message_packets':('relation','deletion_account')})
                    self.assertEqual(len(remote.DAILY_TABLES),24)
                elif self.count == 17:
                    snapshot.assert_called_once_with(remote.BACKUP_TABLES,
                        omit_columns={'message_packets':('personal_collected',)})
                    self.assertEqual(len(remote.BACKUP_TABLES),23)
                else:
                    snapshot.assert_called_once_with(remote.ATTACHMENT_TABLES)
                    self.assertEqual(len(remote.ATTACHMENT_TABLES),22)

    def check_activation(self, failure, existing_workers=False):
        with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
            root = Path(directory); live = root / 'release'; live.mkdir(); (live / 'version').write_text('old')
            work = root / 'deployment'; work.mkdir(); candidate = work / 'candidate'; candidate.mkdir()
            (candidate / 'version').write_text('new'); (work / 'objects-backup').mkdir()
            config = {'commit':'a'*40, 'baseline':{}, 'files':{}}
            before = {'tables':{'message_packets':'preserved'}, 'versions':[{'version':n} for n in range(1,(self.previous_count or self.count - 1) + 1)]}
            state = {'value':before}
            workers = {'active': True}
            def migrate(_):
                if existing_workers: self.assertFalse(workers['active'])
                state['value'] = dict(before, versions=[{'version':self.count}])
                if failure == 'migration': raise RuntimeError('failed before opening')
            def restore(*_, **kwargs): state['value'] = before
            for module, name, options in [
                (remote,'DATA',{'new':root}), (remote,self.review_name,{}),
                (remote,self.snapshot_name,{'side_effect':lambda:state['value']}),
                (remote,'attachment_versions',{'return_value':before['versions']}),
                (remote,'own_state',{'return_value':{}}), (remote,'preservation',{}),
                (remote,self.verify_name,{}),
                (backups,'own_free_bytes',{'return_value':2**30}),
                (backups,'required_backup_space',{'return_value':1024}),
                (backups,'objects_snapshot',{'return_value':{}}),
                (backups,'backup',{'return_value':'backup-hash'}),
                (backups,'validate_restore',{}), (backups,'migrate',{'side_effect':migrate})]:
                stack.enter_context(patch.object(module, name, **options))
            command = stack.enter_context(patch.object(remote,'run',return_value=b'0'))
            returned = stack.enter_context(patch.object(backups,'restore',side_effect=restore))
            ready = stack.enter_context(patch.object(remote,'wait_ready',side_effect=RuntimeError('failed after opening') if failure=='opened' else None))
            activate = getattr(remote,self.activate_name)
            if existing_workers:
                stop_attempts = 0
                def start_workers():
                    workers['active'] = True
                    if failure == 'worker-start': raise RuntimeError('worker readiness failed')
                def stop_workers():
                    nonlocal stop_attempts
                    stop_attempts += 1
                    workers['active'] = False
                    if failure == 'worker-stop' and stop_attempts == 1:
                        raise RuntimeError('partial worker stop failed')
                def activate(config, work, candidate, before_state):
                    return remote.activate_database(config, work, candidate, {
                        'before_state': before_state,
                        'review': getattr(remote, self.review_name),
                        'snapshot': getattr(remote, self.snapshot_name),
                        'versions': self.previous_count or self.count - 1,
                        'verify': getattr(remote, self.verify_name),
                        'stop_existing': stop_workers,
                        'resume_existing': start_workers, 'start': start_workers,
                    })
            if failure:
                with self.assertRaises(RuntimeError): activate(config,work,candidate,{})
            else: activate(config,work,candidate,{})
            receipt = json.loads((work / 'result.json').read_text())
            commands = [c.args[0] for c in command.call_args_list]
            self.assertTrue(all(c[:2]==['systemctl','show'] or c in [['systemctl','start',remote.UNIT],['systemctl','stop',remote.UNIT]] for c in commands))
            if failure == 'migration':
                self.assertEqual(receipt['failure'], {'phase':'migration',
                    'type':'RuntimeError', 'reason':'failed before opening'})
                returned.assert_called_once_with(work,before,'backup-hash',snapshot=getattr(remote,self.snapshot_name))
                self.assertTrue(receipt['rollback_verified']); self.assertEqual(state['value'],before)
                self.assertEqual((live / 'version').read_text(),'old')
            elif failure in ('opened', 'worker-start'):
                self.assertEqual(receipt['failure']['phase'], 'opening-web' if failure == 'opened' else 'starting-workers')
                returned.assert_not_called(); self.assertTrue(receipt['new_state_preserved'])
                self.assertFalse(receipt['rollback_verified']); self.assertEqual(commands[-1],['systemctl','stop',remote.UNIT])
                self.assertEqual((live / 'version').read_text(),'new')
            elif failure == 'worker-stop':
                self.assertEqual(receipt['failure']['phase'], 'stopping')
                returned.assert_not_called(); self.assertTrue(receipt['rollback_verified'])
                self.assertEqual(state['value'], before)
                self.assertEqual((live / 'version').read_text(), 'old')
                backups.backup.assert_not_called(); backups.migrate.assert_not_called()
            else:
                returned.assert_not_called(); self.assertEqual(receipt['status'],'published')
                self.assertTrue(receipt['private_backup_retained']); self.assertEqual((live / 'version').read_text(),'new')
                ready.assert_called_once_with(config['files'])
            self.assertTrue((work / 'objects-backup').is_dir())
            if existing_workers:
                self.assertEqual(workers['active'], failure not in ('opened', 'worker-start'))

    def test_success_retains_backup_and_previous_release(self): self.check_activation(None)
    def test_preopening_failure_restores_schema_and_previous_release(self): self.check_activation('migration')
    def test_postopening_failure_preserves_new_data_and_stops_only_own_service(self): self.check_activation('opened')


class BackupDeploymentTests(AttachmentDeploymentTests):
    count = 17
    before_key = 'BACKUP_BEFORE'
    reviewed_key = 'BACKUP_REVIEWED'
    review_name = 'backup_review'
    snapshot_name = 'backup_snapshot'
    verify_name = 'verify_backup_migration'
    activate_name = 'activate_backups'
    table_name = 'personal_removals'

    def test_snapshot_column_projection_is_bounded_and_parameterized(self):
        for columns in [{'other_table':('personal_collected',)},
                        {'message_packets':("x';drop table accounts;--",)},
                        {'message_packets':'personal_collected'}]:
            with patch.object(backups,'node') as query, self.assertRaises(RuntimeError):
                backups.database_snapshot(('message_packets',),omit_columns=columns)
            query.assert_not_called()
        with patch.object(backups,'node',return_value=b'{"tables":{},"versions":[]}') as query:
            remote.backup_snapshot()
        code = query.call_args.args[0]
        self.assertIn('to_jsonb(t)-$1::text[]',code)
        self.assertIn('"message_packets": ["personal_collected"]',code)


class DailyDeploymentTests(AttachmentDeploymentTests):
    count = 18
    before_key = 'DAILY_BEFORE'
    reviewed_key = 'DAILY_REVIEWED'
    review_name = 'daily_review'
    snapshot_name = 'daily_snapshot'
    verify_name = 'verify_daily_migration'
    activate_name = 'activate_daily'
    table_name = 'daily_controls'

    def test_only_exact_reviewed_sources_and_predecessor_allow_migration(self):
        incoming_lock = json.loads(reviewed_runtime_lock())
        old_lock = json.loads(json.dumps(incoming_lock))
        old_lock['packages']['']['dependencies'].pop('web-push')
        old_lock['packages']['']['devDependencies'].pop('@types/web-push')
        added = set(runtime.PACKAGES) - {'debug','inherits','minimist','ms','safe-buffer'}
        for name in added | {'@types/web-push'}:
            old_lock['packages'].pop('node_modules/' + name)
        for name in set(runtime.PACKAGES) - added:
            entry = old_lock['packages']['node_modules/' + name]
            restored = {}
            for field, value in entry.items():
                restored[field] = value
                if field == 'integrity': restored['dev'] = True
            old_lock['packages']['node_modules/' + name] = restored
        old_bytes = (json.dumps(old_lock, indent=2, ensure_ascii=False) + '\n').encode()
        self.assertEqual(hashlib.sha256(old_bytes).hexdigest(), runtime.BEFORE_LOCK)
        with tempfile.TemporaryDirectory() as directory:
            old, new = Path(directory) / 'old', Path(directory) / 'new'
            self.migrations(new)
            package = json.loads(reviewed_runtime_lock())['packages']['']
            old_package = json.loads(json.dumps(package))
            old_package['dependencies'].pop('web-push')
            old_package['devDependencies'].pop('@types/web-push')
            previous = {'src/main.ts':b'old', 'package.json':json.dumps(old_package).encode(),
                        'package-lock.json':old_bytes, '.nvmrc':b'24.14.0'}
            incoming = dict(previous, **{'src/main.ts':b'reviewed',
                'package.json':json.dumps(package).encode(),
                'package-lock.json':reviewed_runtime_lock()})
            for path in (new / 'src/server/database/migrations').iterdir():
                name = str(path.relative_to(new)); incoming[name] = path.read_bytes()
                if not path.name.startswith('018'): previous[name] = path.read_bytes()
            for root, files in [(old,previous),(new,incoming)]:
                for name, blob in files.items():
                    path = root / name; path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(blob)
            exports = {remote.DAILY_BEFORE:previous,remote.DAILY_REVIEWED:incoming}
            with patch.object(backups,'git_export',side_effect=lambda r:exports[r]), patch.object(remote,'run',return_value=b'v24.14.0'):
                remote.compatibility(new,old)
                for root, name in [(old,'src/main.ts'),(new,'src/main.ts'),
                                   (new,'src/server/database/migrations/001.sql'),
                                   (new,'package-lock.json'),(new,'.nvmrc'),(new,'package.json')]:
                    path = root/name; blob = path.read_bytes();path.write_bytes(b'unreviewed')
                    with self.assertRaises((RuntimeError,json.JSONDecodeError)):
                        remote.compatibility(new,old)
                    path.write_bytes(blob)

    def test_snapshot_keeps_all_existing_fields_and_initial_tables_are_empty(self):
        with patch.object(backups,'database_snapshot') as snapshot:
            remote.daily_snapshot()
            snapshot.assert_called_once_with(remote.DAILY_TABLES,
                omit_columns={'message_packets':('relation','deletion_account')})
        self.assertEqual(len(remote.DAILY_TABLES),24)
        with tempfile.TemporaryDirectory() as directory:
            candidate=Path(directory);self.migrations(candidate)
            versions=remote.attachment_versions(candidate)
            before={'versions':versions[:-1],'tables':{'existing':'preserved'}}
            with patch.object(remote,'daily_snapshot',return_value=dict(before,versions=versions)), patch.object(backups,'pg',return_value=b't') as pg:
                remote.verify_daily_migration(candidate,before)
            sql=pg.call_args.args[0][-1]
            for table in remote.DAILY_NEW_TABLES:
                self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.'+table+')',sql)
                self.assertIn('sum(charge) FROM hash_talk.'+table,sql)
            self.assertIn('relation IS NOT NULL OR deletion_account IS NOT NULL',sql)



class LinkedDeploymentTests(AttachmentDeploymentTests):
    count = 19
    before_key = 'LINKED_BEFORE'
    reviewed_key = 'LINKED_REVIEWED'
    review_name = 'linked_review'
    snapshot_name = 'linked_snapshot'
    verify_name = 'verify_linked_migration'
    activate_name = 'activate_linked'

    def test_migration_checksums_existing_data_and_ledger_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory); self.migrations(candidate)
            versions = remote.attachment_versions(candidate)
            before = {'versions':versions[:-1], 'tables':{'login_sessions':'preserved',
                      'accounts':'preserved', 'content_usage':'preserved'}}
            after = dict(before, versions=versions)
            with patch.object(remote,'linked_snapshot',return_value=after), patch.object(backups,'pg',return_value=b't') as pg:
                remote.verify_linked_migration(candidate,before)
            self.assertIn('login_sessions WHERE NOT wallet_confirmed',pg.call_args.args[0][-1])
            for invalid in [dict(after,tables={}), dict(after,versions=versions[:-1])]:
                with patch.object(remote,'linked_snapshot',return_value=invalid), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                    remote.verify_linked_migration(candidate,before)
                pg.assert_not_called()
            with patch.object(remote,'linked_snapshot',return_value=after), patch.object(backups,'pg',return_value=b'f'), self.assertRaises(RuntimeError):
                remote.verify_linked_migration(candidate,before)
        with patch.object(backups,'database_snapshot') as snapshot:
            remote.linked_snapshot()
            snapshot.assert_called_once_with(remote.LINKED_TABLES,
                omit_columns={'login_sessions':('wallet_confirmed',)})
        self.assertEqual(len(remote.LINKED_TABLES),29)
        self.assertTrue(set(remote.DAILY_NEW_TABLES).issubset(remote.LINKED_TABLES))


class GroupsDeploymentTests(AttachmentDeploymentTests):
    count = 24
    previous_count = 19
    before_key = 'GROUPS_BEFORE'
    reviewed_key = 'GROUPS_REVIEWED'
    review_name = 'groups_review'
    snapshot_name = 'groups_snapshot'
    verify_name = 'verify_groups_migration'
    activate_name = 'activate_groups'

    def test_migration_checksums_existing_data_and_ledger_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory); self.migrations(candidate)
            versions = remote.attachment_versions(candidate)
            before = {'versions':versions[:19], 'tables':{'login_sessions':'preserved',
                      'message_packets':'preserved', 'content_usage':'preserved'}}
            after = dict(before, versions=versions)
            with patch.object(remote,'groups_snapshot',return_value=after), patch.object(backups,'pg',return_value=b't') as pg:
                remote.verify_groups_migration(candidate,before)
            sql = pg.call_args.args[0][-1]
            for table in remote.GROUPS_NEW_TABLES:
                self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.'+table+')',sql)
                self.assertIn('sum(charge) FROM hash_talk.'+table,sql)
            for invalid in [dict(after,tables={}), dict(after,versions=versions[:-1])]:
                with patch.object(remote,'groups_snapshot',return_value=invalid), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                    remote.verify_groups_migration(candidate,before)
                pg.assert_not_called()
            with patch.object(remote,'groups_snapshot',return_value=after), patch.object(backups,'pg',return_value=b'f'), self.assertRaises(RuntimeError):
                remote.verify_groups_migration(candidate,before)
            with patch.object(remote,'groups_snapshot',return_value=after), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                remote.verify_groups_migration(candidate,dict(before,versions=versions[:23]))
            pg.assert_not_called()
        with patch.object(backups,'database_snapshot') as snapshot:
            remote.groups_snapshot()
            snapshot.assert_called_once_with(remote.LINKED_TABLES)
        self.assertEqual(len(remote.GROUPS_TABLES),29)
        self.assertEqual(len(set(remote.GROUPS_NEW_TABLES)),16)


class RepresentativesDeploymentTests(AttachmentDeploymentTests):
    count = 25
    previous_count = 24
    before_key = 'REPRESENTATIVES_BEFORE'
    reviewed_key = 'REPRESENTATIVES_REVIEWED'
    review_name = 'representatives_review'
    snapshot_name = 'representatives_snapshot'
    verify_name = 'verify_representatives_migration'
    activate_name = 'activate_representatives'

    def test_migration_checksums_existing_data_and_ledger_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory); self.migrations(candidate)
            versions = remote.attachment_versions(candidate)
            before = {'versions':versions[:24], 'tables':{'login_sessions':'preserved',
                      'group_packets':'preserved', 'status_posts':'preserved', 'content_usage':'preserved'}}
            after = dict(before, versions=versions)
            with patch.object(remote,'representatives_snapshot',return_value=after), patch.object(backups,'pg',return_value=b't') as pg:
                remote.verify_representatives_migration(candidate,before)
            sql = pg.call_args.args[0][-1]
            for table in remote.REPRESENTATIVES_NEW_TABLES:
                self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.'+table+')',sql)
            for table in remote.DAILY_NEW_TABLES+remote.GROUPS_NEW_TABLES+remote.REPRESENTATIVES_NEW_TABLES:
                self.assertIn('sum(charge) FROM hash_talk.'+table,sql)
            for invalid in [dict(after,tables={}), dict(after,versions=versions[:-1])]:
                with patch.object(remote,'representatives_snapshot',return_value=invalid), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                    remote.verify_representatives_migration(candidate,before)
                pg.assert_not_called()
            with patch.object(remote,'representatives_snapshot',return_value=after), patch.object(backups,'pg',return_value=b'f'), self.assertRaises(RuntimeError):
                remote.verify_representatives_migration(candidate,before)
            with patch.object(remote,'representatives_snapshot',return_value=after), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                remote.verify_representatives_migration(candidate,dict(before,versions=versions[:23]))
            pg.assert_not_called()
        with patch.object(backups,'database_snapshot') as snapshot:
            remote.representatives_snapshot()
            snapshot.assert_called_once_with(remote.REPRESENTATIVES_TABLES)
        self.assertEqual(len(set(remote.REPRESENTATIVES_TABLES)),45)
        self.assertEqual(len(set(remote.REPRESENTATIVES_NEW_TABLES)),3)


class CommunityFeedCodeTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.live, self.candidate = self.root / 'release', self.root / 'candidate'
        for path in [self.live, self.candidate]:
            DeploymentTests().runtime(path)
            (path / 'src/server/database/communities.ts').write_text('existing community reader')
            (path / 'src/server/database/community-discovery.ts').write_text('existing feed reader')
        (self.candidate / 'src/server/database/communities.ts').write_text('reviewed public photo references')
        (self.candidate / 'src/server/database/community-discovery.ts').write_text('reviewed bounded photo batch')
        self.exports = {
            reviewed_code.COMMUNITY_FEED_BEFORE: self.export(self.live),
            reviewed_code.COMMUNITY_FEED_REVIEWED: self.export(self.candidate),
        }

    def export(self, path):
        return {str(p.relative_to(path)): p.read_bytes() for p in path.rglob('*') if p.is_file()}

    def test_exact_read_projection_uses_code_exchange_without_migration(self):
        work = self.root / 'work'; work.mkdir()
        archive = work / 'build.tar.gz'; archive.write_bytes(b'synthetic archive')
        config = dict(manifest(), archive_sha256=remote.digest(archive), baseline={})
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              patch.object(remote, 'run', return_value=b'v24.14.0'),
              patch.object(remote, 'database_review') as migration_review):
            remote.compatibility(self.candidate, self.live)
            migration_review.assert_not_called()
            with (patch.object(remote, 'DATA', self.root),
                  patch.object(remote, 'preflight', return_value={}),
                  patch.object(remote, 'prepare', return_value=self.candidate),
                  patch.object(remote, 'preservation'), patch.object(remote, 'own_state', return_value={}),
                  patch.object(remote, 'wait_ready'), patch.object(remote, 'prune_completed'),
                  patch.object(remote, 'exchange', side_effect=lambda c,p,verify: verify()) as exchange,
                  patch.object(remote, 'activate_communities') as migrate):
                self.assertEqual(remote.activate(config, work)['status'], 'published')
                exchange.assert_called_once(); migrate.assert_not_called()

    def test_read_projection_pin_rejects_unreviewed_code_sql_and_executor(self):
        for relative in ['communities.ts', 'community-discovery.ts', 'index.ts', 'migrations/001.sql']:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes(); path.write_text('unreviewed change')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)
        (self.live / 'src/server/database/index.ts').write_text('different predecessor')
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class RankingMetricsCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        (self.live / 'src/server/database/community-ranking-metrics.ts').write_text('existing ranking query')
        (self.candidate / 'src/server/database/community-ranking-metrics.ts').write_text('reviewed transaction-scoped JIT setting')
        self.exports = {
            reviewed_code.RANKING_METRICS_BEFORE: self.export(self.live),
            reviewed_code.RANKING_METRICS_REVIEWED: self.export(self.candidate),
        }

    def test_unreviewed_metric_query_is_rejected(self):
        (self.candidate / 'src/server/database/community-ranking-metrics.ts').write_text('unreviewed query')
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class MobileOpeningCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        (self.live / 'src/server/database/authentication.ts').write_text('existing atomic account login')
        (self.candidate / 'src/server/database/authentication.ts').write_text('reviewed provisional ID with atomic confirmation')
        self.exports = {
            reviewed_code.MOBILE_OPENING_BEFORE: self.export(self.live),
            reviewed_code.MOBILE_OPENING_REVIEWED: self.export(self.candidate),
        }

    def test_authentication_code_must_match_exact_review(self):
        (self.candidate / 'src/server/database/authentication.ts').write_text('unreviewed authorization change')
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class MessageRemovalCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        for relative in ['backups.ts', 'changes.ts', 'contacts.ts', 'messages.ts']:
            (self.live / 'src/server/database' / relative).write_text('existing signed operation')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed post-commit removal control')
        self.exports = {
            reviewed_code.MESSAGE_REMOVAL_BEFORE: self.export(self.live),
            reviewed_code.MESSAGE_REMOVAL_REVIEWED: self.export(self.candidate),
        }

    def test_removal_code_rejects_unreviewed_changes_in_each_allowed_module(self):
        for relative in ['backups.ts', 'changes.ts', 'contacts.ts', 'messages.ts']:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes()
                path.write_text('unreviewed operation')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)


class PoseModerationCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        for relative in ['community-media.ts', 'public-moderation.ts', 'vault-quota.ts']:
            (self.live / 'src/server/database' / relative).write_text('existing public review')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed post-publication video review')
        self.exports = {
            reviewed_code.POSE_MODERATION_BEFORE: self.export(self.live),
            reviewed_code.POSE_MODERATION_REVIEWED: self.export(self.candidate),
        }

    def test_each_review_module_requires_exact_reviewed_bytes(self):
        for relative in ['community-media.ts', 'public-moderation.ts', 'vault-quota.ts']:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes()
                path.write_text('unreviewed authorization change')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)


class DatabasePoolCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        (self.live / 'src/server/database/index.ts').write_text('pool web 4, worker 1')
        (self.candidate / 'src/server/database/index.ts').write_text('pool web 16, worker 4')
        self.exports = {
            reviewed_code.POOL_SIZE_BEFORE: self.export(self.live),
            reviewed_code.POOL_SIZE_REVIEWED: self.export(self.candidate),
        }


class ActivityPreviewCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        for relative, before, after in [
                ('community-posts.ts', 'reply notices', 'reply notices with readMany preview'),
                ('community-interactions.ts', 'notice rows', 'notice rows with empty preview')]:
            (self.live / 'src/server/database' / relative).write_text(before)
            (self.candidate / 'src/server/database' / relative).write_text(after)
        self.exports = {
            reviewed_code.ACTIVITY_PREVIEW_BEFORE: self.export(self.live),
            reviewed_code.ACTIVITY_PREVIEW_REVIEWED: self.export(self.candidate),
        }


class SavedBookmarkCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        for relative in ['community-discovery.ts', 'community-interaction-view.ts', 'community-preferences.ts']:
            (self.live / 'src/server/database' / relative).write_text('existing bounded reader')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed private saved preference projection')
        self.exports = {
            reviewed_code.SAVED_BOOKMARK_BEFORE: self.export(self.live),
            reviewed_code.SAVED_BOOKMARK_REVIEWED: self.export(self.candidate),
        }

    def test_bookmark_projection_requires_exact_bytes_in_all_three_modules(self):
        for relative in ['community-discovery.ts', 'community-interaction-view.ts', 'community-preferences.ts']:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes(); path.write_text('unreviewed preference write')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)


class ChatParityCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        self.changed_modules = ['message-index.ts', 'messages.ts', 'social-crypto.ts',
                                'social-history.ts', 'social-read-receipts.ts', 'social-actions.ts']
        for relative in self.changed_modules[:-1]:
            (self.live / 'src/server/database' / relative).write_text('existing chat operation')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed chat operation')
        (self.live / 'src/server/database/social-reactions.ts').write_text('existing reaction admission')
        (self.candidate / 'src/server/database/social-actions.ts').write_text('reviewed own-text edit admission')
        self.exports = {
            reviewed_code.CHAT_PARITY_BEFORE: self.export(self.live),
            reviewed_code.CHAT_PARITY_REVIEWED: self.export(self.candidate),
        }

    def test_chat_modules_and_renamed_action_require_exact_reviewed_bytes(self):
        for relative in self.changed_modules:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes(); path.write_text('unreviewed chat operation')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)

    def test_old_reaction_module_cannot_remain_in_candidate(self):
        (self.candidate / 'src/server/database/social-reactions.ts').write_text('unexpected legacy action path')
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class PublicDmOpeningCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        self.changed_modules = ['social-crypto.ts', 'social-dm.ts', 'social-matrix.ts',
                                'social-media.ts', 'social-read-receipts.ts', 'social-conversations.ts']
        for relative in self.changed_modules[:-1]:
            (self.live / 'src/server/database' / relative).write_text('existing public DM operation')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed direct public DM operation')
        (self.candidate / 'src/server/database/social-conversations.ts').write_text('reviewed atomic opening')
        self.exports = {
            reviewed_code.PUBLIC_DM_OPENING_BEFORE: self.export(self.live),
            reviewed_code.PUBLIC_DM_OPENING_REVIEWED: self.export(self.candidate),
        }

    def test_direct_dm_operations_require_exact_reviewed_bytes(self):
        for relative in self.changed_modules:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes(); path.write_text('unreviewed public DM operation')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)

    def test_opening_module_cannot_be_omitted(self):
        (self.candidate / 'src/server/database/social-conversations.ts').unlink()
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class FollowedAlertsCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        self.changed_modules = ['daily.ts', 'index.ts', 'public-notification-preview.ts']
        for relative in self.changed_modules:
            (self.live / 'src/server/database' / relative).write_text('existing preview')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed followed alert')
        self.exports = {
            reviewed_code.FOLLOWED_ALERTS_BEFORE: self.export(self.live),
            reviewed_code.FOLLOWED_ALERTS_REVIEWED: self.export(self.candidate),
        }

    def test_reviewed_followed_alert_modules_pass(self):
        with patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]):
            self.assertTrue(remote.database_code_reviewed(self.candidate, self.live))

    def test_followed_alert_modules_require_exact_reviewed_bytes(self):
        for relative in self.changed_modules:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes(); path.write_text('unreviewed preview')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)


class ScopedSnapshotCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        self.changed_modules = ['groups.ts', 'social-dm.ts', 'social-history.ts']
        for relative in self.changed_modules:
            (self.live / 'src/server/database' / relative).write_text('existing exclusive read')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed shared read')
        self.exports = {
            reviewed_code.SCOPED_SNAPSHOT_BEFORE: self.export(self.live),
            reviewed_code.SCOPED_SNAPSHOT_REVIEWED: self.export(self.candidate),
        }

    def test_each_snapshot_module_requires_exact_reviewed_bytes(self):
        for relative in self.changed_modules:
            with self.subTest(path=relative):
                path = self.candidate / 'src/server/database' / relative
                original = path.read_bytes(); path.write_text('unreviewed read or write')
                try:
                    with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
                          self.assertRaises(RuntimeError)):
                        remote.compatibility(self.candidate, self.live)
                finally:
                    path.write_bytes(original)


class OwnerReviewMediaCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        for relative in ['public-profile.ts', 'public-moderation.ts']:
            (self.live / 'src/server/database' / relative).write_text('existing signed owner reads')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed retained owner subject')
        self.exports = {
            reviewed_code.OWNER_REVIEW_MEDIA_BEFORE: self.export(self.live),
            reviewed_code.OWNER_REVIEW_MEDIA_REVIEWED: self.export(self.candidate),
        }


class RequiredCommunityTopicsCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        relative = 'src/server/database/community-classification.ts'
        (self.live / relative).write_text('existing optional admission')
        (self.candidate / relative).write_text('reviewed required admission')
        self.exports = {
            reviewed_code.REQUIRED_COMMUNITY_TOPICS_BEFORE: self.export(self.live),
            reviewed_code.REQUIRED_COMMUNITY_TOPICS_REVIEWED: self.export(self.candidate),
        }

    def test_required_admission_rejects_unreviewed_bytes(self):
        (self.candidate / 'src/server/database/community-classification.ts').write_text('unreviewed admission')
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class AutomaticActivityCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        for relative in ['community-interactions.ts', 'community-posts.ts', 'profile-notifications.ts']:
            (self.live / 'src/server/database' / relative).write_text('existing committed notifications')
            (self.candidate / 'src/server/database' / relative).write_text('reviewed generic transaction wakeups')
        (self.candidate / 'src/server/database/public-notice-wake.ts').write_text('reviewed bounded recipient frames')
        self.exports = {
            reviewed_code.AUTOMATIC_ACTIVITY_BEFORE: self.export(self.live),
            reviewed_code.AUTOMATIC_ACTIVITY_REVIEWED: self.export(self.candidate),
        }

    def test_new_wake_module_must_match_the_exact_review(self):
        (self.candidate / 'src/server/database/public-notice-wake.ts').write_text('unreviewed wake')
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              self.assertRaises(RuntimeError)):
            remote.compatibility(self.candidate, self.live)


class CallsDeploymentTests(AttachmentDeploymentTests):
    count = 27
    previous_count = 25
    before_key = 'CALLS_BEFORE'
    reviewed_key = 'CALLS_REVIEWED'
    review_name = 'calls_review'
    snapshot_name = 'calls_snapshot'
    verify_name = 'verify_calls_migration'
    activate_name = 'activate_calls'

    def test_migration_checksums_existing_data_and_ledger_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory); self.migrations(candidate)
            versions = remote.attachment_versions(candidate)
            before = {'versions':versions[:25], 'tables':{'login_sessions':'preserved',
                      'group_packets':'preserved', 'push_subscriptions':'preserved', 'content_usage':'preserved'}}
            after = dict(before, versions=versions)
            with patch.object(remote,'calls_snapshot',return_value=after), patch.object(backups,'pg',return_value=b't') as pg:
                remote.verify_calls_migration(candidate,before)
            sql = pg.call_args.args[0][-1]
            for table in remote.CALLS_NEW_TABLES:
                self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.'+table+')',sql)
            for table in remote.DAILY_NEW_TABLES+remote.GROUPS_NEW_TABLES+remote.REPRESENTATIVES_NEW_TABLES+remote.CALLS_NEW_TABLES:
                self.assertIn('sum(charge) FROM hash_talk.'+table,sql)
            for invalid in [dict(after,tables={}), dict(after,versions=versions[:-1])]:
                with patch.object(remote,'calls_snapshot',return_value=invalid), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                    remote.verify_calls_migration(candidate,before)
                pg.assert_not_called()
            with patch.object(remote,'calls_snapshot',return_value=after), patch.object(backups,'pg',return_value=b'f'), self.assertRaises(RuntimeError):
                remote.verify_calls_migration(candidate,before)
            with patch.object(remote,'calls_snapshot',return_value=after), patch.object(backups,'pg') as pg, self.assertRaises(RuntimeError):
                remote.verify_calls_migration(candidate,dict(before,versions=versions[:26]))
            pg.assert_not_called()
        with patch.object(backups,'database_snapshot') as snapshot:
            remote.calls_snapshot()
            snapshot.assert_called_once_with(remote.CALLS_TABLES)
        self.assertEqual(len(set(remote.CALLS_TABLES)),48)
        self.assertEqual(len(set(remote.CALLS_NEW_TABLES)),2)


class CommunitiesDeploymentTests(AttachmentDeploymentTests):
    count = 43
    previous_count = 27
    before_key = 'COMMUNITIES_BEFORE'
    reviewed_key = 'COMMUNITIES_REVIEWED'
    review_name = 'communities_review'
    snapshot_name = 'communities_snapshot'
    verify_name = 'verify_communities_migration'
    activate_name = 'activate_communities'

    def test_only_exact_reviewed_sources_and_predecessor_allow_migration(self):
        tables = ('\n'.join(remote.COMMUNITIES_TABLES + ('schema_migrations',))+'\n').encode()
        with patch.object(backups, 'pg', return_value=tables):
            super().test_only_exact_reviewed_sources_and_predecessor_allow_migration()

    def test_migration_checksums_existing_data_and_ledger_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            candidate = Path(directory); self.migrations(candidate)
            versions = remote.attachment_versions(candidate)
            before = {'versions':versions[:27], 'tables':{'login_sessions':'preserved',
                'message_packets':'preserved','personal_removals':'preserved','content_usage':'preserved'}}
            after = dict(before, versions=versions)
            tables = ('\n'.join(remote.COMMUNITIES_TABLES + remote.COMMUNITIES_NEW_TABLES + ('schema_migrations',))+'\n').encode()
            with patch.object(remote, self.snapshot_name, return_value=after), patch.object(backups, 'pg', side_effect=[tables,b't']) as pg:
                remote.verify_communities_migration(candidate, before)
            sql = pg.call_args.args[0][-1]
            for table in remote.COMMUNITIES_NEW_TABLES:
                self.assertIn('NOT EXISTS(SELECT 1 FROM hash_talk.' + table + ')', sql)
            for table in remote.DAILY_NEW_TABLES + remote.GROUPS_NEW_TABLES + remote.REPRESENTATIVES_NEW_TABLES + remote.CALLS_NEW_TABLES:
                self.assertIn('sum(charge) FROM hash_talk.' + table, sql)
            for invalid in [dict(after, tables={}), dict(after, versions=versions[:-1])]:
                with patch.object(remote, self.snapshot_name, return_value=invalid), patch.object(backups, 'pg') as pg, self.assertRaises(RuntimeError):
                    remote.verify_communities_migration(candidate, before)
                pg.assert_not_called()
            with patch.object(remote, self.snapshot_name, return_value=after), patch.object(backups, 'pg', side_effect=[tables,b'f']), self.assertRaises(RuntimeError):
                remote.verify_communities_migration(candidate, before)
            with patch.object(remote, self.snapshot_name, return_value=after), patch.object(backups, 'pg') as pg, self.assertRaises(RuntimeError):
                remote.verify_communities_migration(candidate, dict(before, versions=versions[:26]))
            pg.assert_not_called()

    def test_schema_inventory_refuses_unreviewed_existing_or_missing_tables(self):
        for count in [27, 43]:
            expected = set(remote.COMMUNITIES_TABLES) | {'schema_migrations'}
            if count == 43: expected.update(remote.COMMUNITIES_NEW_TABLES)
            actual = ('\n'.join(sorted(expected))+'\n').encode()
            with patch.object(backups, 'pg', return_value=actual):
                remote.verify_community_tables(tuple(expected-{'schema_migrations'}))
            for invalid in [actual+b'unreviewed_table\n', b'accounts\nschema_migrations\n']:
                with patch.object(backups, 'pg', return_value=invalid), self.assertRaises(RuntimeError):
                    remote.verify_community_tables(tuple(expected-{'schema_migrations'}))
        self.assertEqual(len(set(remote.COMMUNITIES_TABLES)), 50)
        self.assertEqual(len(set(remote.COMMUNITIES_NEW_TABLES)), 26)

    def test_partial_migration_snapshot_remains_available_for_verified_rollback(self):
        partial = {'versions':[{'version':i+1} for i in range(32)], 'tables':{'accounts':'preserved'}}
        with patch.object(backups, 'database_snapshot', return_value=partial) as query:
            self.assertEqual(remote.communities_snapshot(), partial)
        query.assert_called_once_with(remote.COMMUNITIES_TABLES)

    def test_snapshot_reads_all_43_migrations_without_a_truncated_success(self):
        def read(code):
            limit = int(re.search(r'schema_migrations ORDER BY version LIMIT (\d+)', code).group(1))
            return json.dumps({'tables':{},'versions':[{'version':i+1} for i in range(min(limit,43))]}).encode()
        with patch.object(backups, 'node', side_effect=read):
            snapshot = backups.database_snapshot(remote.COMMUNITIES_TABLES)
        self.assertEqual(len(snapshot['versions']), 43)

    def test_common_activation_routes_43_to_the_reviewed_community_transition(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory); candidate = work/'candidate'; self.migrations(candidate)
            (work/'build.tar.gz').write_bytes(b'fixture')
            with patch.object(remote, 'preflight', return_value={}), patch.object(remote, 'prepare', return_value=candidate), patch.object(remote, 'preservation'), patch.object(remote, 'own_state', return_value={}), patch.object(remote, 'database_files', side_effect=lambda path: {'new':'hash'} if path == candidate else {'old':'hash'}), patch.object(remote, 'activate_communities', return_value={'published':True}) as activate, patch.object(remote, 'activate_attachments') as wrong:
                result = remote.activate(dict(manifest(), archive_sha256=remote.digest(work/'build.tar.gz'), baseline={}), work)
            self.assertEqual(result, {'published':True})
            activate.assert_called_once(); wrong.assert_not_called()


class FailedCodeRetentionTests(unittest.TestCase):
    def failed(self, root, commit='a' * 40):
        work = root / ('deployment-' + commit); work.mkdir()
        (work / 'build.tar.gz').write_bytes(b'code artifact')
        (work / 'candidate').mkdir(); (work / 'candidate/code.ts').write_text('unpublished code')
        state = dict(status='failed', commit=commit, code_only=True,
                     rollback_verified=True, workers_ready=True)
        (work / 'result.json').write_text(json.dumps(state))
        return work, state

    def test_verified_failed_code_frees_slot_and_retains_receipt_without_touching_live_data(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); work, state = self.failed(root)
            (root / 'release').mkdir(); (root / 'release/live').write_text('active')
            (root / 'objects').mkdir(); (root / 'objects/accepted').write_text('preserve')
            with patch.object(remote, 'DATA', root):
                remote.prune_completed(root / ('deployment-' + 'b' * 40))
            self.assertFalse(work.exists())
            self.assertEqual(json.loads((root / 'release-failures' / ('a' * 40 + '.json')).read_text()), state)
            self.assertEqual((root / 'release/live').read_text(), 'active')
            self.assertEqual((root / 'objects/accepted').read_text(), 'preserve')

    def test_dry_run_checks_capacity_without_deleting_any_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); failed, _ = self.failed(root)
            for commit in ['b' * 40, 'c' * 40]: (root / ('deployment-' + commit)).mkdir()
            with patch.object(remote, 'DATA', root):
                remote.retention_capacity(root / ('deployment-' + 'd' * 40))
            self.assertTrue(failed.is_dir()); self.assertFalse((root / 'release-failures').exists())
            (failed / 'result.json').write_text('{"status":"activating"}')
            with patch.object(remote, 'DATA', root), self.assertRaisesRegex(RuntimeError, 'before upload'):
                remote.retention_capacity(root / ('deployment-' + 'd' * 40))
            self.assertTrue(failed.is_dir())

    def test_unverified_failures_and_data_backups_are_never_reclaimed(self):
        for invalid in ['rollback', 'workers', 'database.dump', 'objects-backup']:
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as directory:
                root = Path(directory); work, state = self.failed(root)
                if invalid == 'rollback': state['rollback_verified'] = False
                elif invalid == 'workers': state['workers_ready'] = False
                elif invalid == 'database.dump': (work / invalid).write_text('preserve database')
                else: (work / invalid).mkdir()
                (work / 'result.json').write_text(json.dumps(state))
                with patch.object(remote, 'DATA', root):
                    if invalid in ['rollback', 'workers']:
                        self.assertEqual(remote.prune_completed(root / ('deployment-' + 'b' * 40)), 0)
                    else:
                        with self.assertRaisesRegex(RuntimeError, 'manual review'):
                            remote.prune_completed(root / ('deployment-' + 'b' * 40))
                self.assertTrue(work.exists()); self.assertFalse((root / 'release-failures').exists())

    def test_worker_recovery_failure_still_records_failed_attempt_and_blocks_cleanup(self):
        import deploy_background as workers
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); work = root / ('deployment-' + 'a' * 40); work.mkdir()
            (root / 'background-units').mkdir(); (work / 'build.tar.gz').write_bytes(b'code')
            candidate = work / 'candidate'; candidate.mkdir()
            config = dict(manifest(), baseline={}, archive_sha256=remote.digest(work / 'build.tar.gz'))
            with (patch.object(remote, 'DATA', root), patch.object(remote, 'preflight', return_value={}),
                  patch.object(remote, 'prepare', return_value=candidate), patch.object(remote, 'preservation'),
                  patch.object(remote, 'own_state', return_value={}), patch.object(remote, 'database_files', return_value={}),
                  patch.object(remote, 'exchange', side_effect=remote.ActivationFailed(True)),
                  patch.object(workers, 'verify_current'), patch.object(workers, 'stop'),
                  patch.object(workers, 'start', side_effect=RuntimeError('worker recovery failed'))):
                with self.assertRaisesRegex(RuntimeError, 'worker recovery failed'):
                    remote.activate(config, work)
            state = json.loads((work / 'result.json').read_text())
            self.assertEqual(state['status'], 'failed'); self.assertTrue(state['rollback_verified'])
            self.assertFalse(state['workers_ready'])
            self.assertFalse(remote.verified_code_failure(work, state))

    def test_failure_records_are_bounded_and_idempotent_for_retrying_artifact_cleanup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(remote, 'DATA', root):
                for number in range(18):
                    commit = f'{number:040x}'; state = dict(status='failed', commit=commit)
                    remote.retain_failure_receipt(state)
                remote.retain_failure_receipt(state)
            records = list((root / 'release-failures').iterdir())
            self.assertEqual(len(records), 16)
            self.assertTrue((root / 'release-failures' / (commit + '.json')).exists())

    def test_preparation_failure_records_recovery_before_any_release_exchange(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); work = root / ('deployment-' + 'a' * 40); work.mkdir()
            (work / 'build.tar.gz').write_bytes(b'code')
            config = dict(manifest(), baseline={}, archive_sha256=remote.digest(work / 'build.tar.gz'))
            with (patch.object(remote, 'DATA', root), patch.object(remote, 'preflight', return_value={}),
                  patch.object(remote, 'prepare', side_effect=RuntimeError('prepare failed')),
                  patch.object(remote, 'preservation'), patch.object(remote, 'healthy'),
                  patch.object(remote, 'own_state', return_value={}), patch.object(remote, 'exchange') as exchange):
                with self.assertRaisesRegex(RuntimeError, 'prepare failed'): remote.activate(config, work)
            exchange.assert_not_called()
            state = json.loads((work / 'result.json').read_text())
            self.assertEqual(state['phase'], 'prepare'); self.assertTrue(state['rollback_verified'])
            self.assertTrue(remote.verified_code_failure(work, state))

    def test_phase_diagnostics_report_failure_without_private_arguments_or_output(self):
        error = subprocess.CalledProcessError(2, ['private-command', 'private-argument'],
                                             stderr=b'private-credential private-content')
        output = io.StringIO()
        with patch.object(remote, 'main', side_effect=error), patch.object(remote.sys, 'stderr', output):
            with self.assertRaises(subprocess.CalledProcessError): remote.execute()
        report = json.loads(output.getvalue())
        self.assertEqual(report['deployment_failure']['exit_code'], 2)
        self.assertEqual(report['timings']['total']['calls'], 1)
        self.assertGreaterEqual(report['timings']['total']['seconds'], 0)
        self.assertNotIn('private-', output.getvalue())


class HistoricalBackupRetentionTests(unittest.TestCase):
    def completed(self, root, commit, timestamp):
        work = root / ('deployment-' + commit)
        work.mkdir()
        (work/'previous').mkdir(); (work/'previous/package.json').write_text('{}')
        (work/'build.tar.gz').write_bytes(b'code')
        (work/'database.dump').write_bytes(b'private database')
        (work/'objects-backup').mkdir(); (work/'objects-backup/file').write_bytes(b'private object')
        marker = work/'result.json'
        marker.write_text(json.dumps({'status':'published','commit':commit,'private_backup_retained':True}))
        os.utime(marker,(timestamp,timestamp))
        return work

    def test_completed_code_releases_slots_without_losing_historical_backups_or_latest_rollback(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old = self.completed(root,'a'*40,1)
            latest = self.completed(root,'b'*40,2)
            interrupted = root/('deployment-'+'c'*40); interrupted.mkdir()
            (interrupted/'result.json').write_text('{"status":"failed"}')
            (old/'qr.tar.gz').write_bytes(b'approved QR artifact')
            receipt = (old/'result.json').read_bytes()
            with patch.object(remote,'DATA',root):
                remote.prune_completed(root/('deployment-'+'d'*40))
            kept = root/'migration-backups'/('a'*40)
            self.assertFalse(old.exists())
            self.assertEqual((kept/'database.dump').read_bytes(),b'private database')
            self.assertEqual((kept/'objects-backup/file').read_bytes(),b'private object')
            self.assertEqual((kept/'result.json').read_bytes(),receipt)
            self.assertEqual((kept/'qr.tar.gz').read_bytes(),b'approved QR artifact')
            self.assertFalse((kept/'previous').exists()); self.assertFalse((kept/'build.tar.gz').exists())
            self.assertTrue((latest/'previous/package.json').is_file())
            self.assertTrue(interrupted.is_dir())

    def test_capacity_proxy_backup_is_retained_only_with_its_exact_receipt(self):
        for tampered in [False, True]:
            with self.subTest(tampered=tampered), tempfile.TemporaryDirectory() as directory:
                root = Path(directory); old = self.completed(root, 'a'*40, 1)
                latest = self.completed(root, 'b'*40, 2)
                backup = old/'capacity-proxy-before.conf'; backup.write_bytes(b'reviewed own proxy')
                marker = old/'result.json'; state = json.loads(marker.read_text())
                state.update(capacity_schema_versions=90, capacity_proxy_before_sha256=remote.digest(backup))
                marker.write_text(json.dumps(state)); os.utime(marker,(1,1))
                if tampered: backup.write_bytes(b'unreviewed proxy')
                with patch.object(remote,'DATA',root):
                    if tampered:
                        with self.assertRaisesRegex(RuntimeError, 'capacity proxy backup'):
                            remote.prune_completed(root/('deployment-'+'c'*40))
                        self.assertTrue((old/'database.dump').exists())
                    else:
                        remote.prune_completed(root/('deployment-'+'c'*40))
                        self.assertEqual((root/'migration-backups'/('a'*40)/backup.name).read_bytes(), b'reviewed own proxy')
                self.assertTrue((latest/'previous/package.json').exists())

    def test_engagement_restore_manifest_is_archived_with_its_dump(self):
        for size in [200, 2048]:
            with self.subTest(size=size), tempfile.TemporaryDirectory() as directory:
                root = Path(directory); old = self.completed(root, 'a'*40, 1)
                latest = self.completed(root, 'b'*40, 2)
                manifest = old/'engagement-backup.json'; manifest.write_bytes(b'x' * size)
                with patch.object(remote,'DATA',root):
                    if size > 1024:
                        with self.assertRaisesRegex(RuntimeError, 'budget/type'):
                            remote.prune_completed(root/('deployment-'+'c'*40))
                        self.assertTrue(manifest.is_file())
                    else:
                        remote.prune_completed(root/('deployment-'+'c'*40))
                        kept = root/'migration-backups'/('a'*40)
                        self.assertEqual((kept/manifest.name).read_bytes(), b'x' * size)
                        self.assertTrue((kept/'database.dump').is_file())
                self.assertTrue((latest/'previous/package.json').exists())

    def test_unexpected_contents_links_or_collisions_stop_before_modifying_backups(self):
        for invalid in ['unexpected','link','collision']:
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as directory:
                root = Path(directory); old = self.completed(root,'a'*40,1)
                self.completed(root,'b'*40,2)
                if invalid == 'unexpected': (old/'unexpected').write_text('preserve')
                elif invalid == 'link':
                    (old/'database.dump').unlink(); (old/'database.dump').symlink_to(old/'result.json')
                else: (root/'migration-backups'/('a'*40)).mkdir(parents=True)
                receipt = (old/'result.json').read_bytes()
                with patch.object(remote,'DATA',root), self.assertRaises(RuntimeError):
                    remote.prune_completed(root/('deployment-'+'d'*40))
                self.assertEqual((old/'result.json').read_bytes(),receipt)
                self.assertTrue((old/'objects-backup/file').is_file())


if __name__ == '__main__':
    unittest.main()


class MediaOutputCodeTests(CommunityFeedCodeTests):
    def setUp(self):
        super().setUp()
        for relative in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / relative).write_bytes(
                (self.live / 'src/server/database' / relative).read_bytes())
        (self.live / 'src/server/database/community-media.ts').write_text('old result reservation')
        (self.candidate / 'src/server/database/community-media.ts').write_text('reviewed atomic reservation upgrade')
        self.exports = {
            reviewed_code.MEDIA_OUTPUT_BEFORE:self.export(self.live),
            reviewed_code.MEDIA_OUTPUT_REVIEWED:self.export(self.candidate),
        }

    def test_unreviewed_reservation_code_is_rejected(self):
        (self.candidate / 'src/server/database/community-media.ts').write_text('unreviewed quota change')
        with patch.object(backups,'git_export',side_effect=lambda sha:self.exports[sha]), self.assertRaises(RuntimeError):
            remote.compatibility(self.candidate,self.live)
