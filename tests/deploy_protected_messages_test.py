"""The protected message release verifies its exact schema and preserves the prior rows."""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'infra/staging'))
import deploy
import deploy_protected_messages as protected
import deploy_remote as base


MODE = {"protected_messages": True}


class ProtectedMessageDeploymentTests(unittest.TestCase):
    def test_executor_loads_the_review_only_for_the_explicit_transition(self):
        files = {'infra/staging/' + p.name: base.digest(p)
                 for p in (ROOT / 'infra/staging').glob('deploy_*.py')}
        code = deploy.executor_code({'files': files, **MODE})
        source = code.rsplit('print(json.dumps', 1)[0]
        source += 'assert callable(sys.modules["deploy_protected_messages"].activate)\n'
        source += 'assert "deploy_database_code_review" not in sys.modules\n'
        subprocess.run([sys.executable, '-c', source], check=True, capture_output=True, timeout=10)
        self.assertLess(len(code.encode()), 64 * 1024)
        self.assertTrue(base.schema_transition_requested(MODE))
        self.assertEqual(base.TRANSITIONS[118], "deploy_protected_messages")

    def test_activation_dispatch_reaches_the_protected_message_review(self):
        with tempfile.TemporaryDirectory() as path:
            work = Path(path)
            candidate = work / 'candidate'
            migrations = candidate / 'src/server/database/migrations'
            migrations.mkdir(parents=True)
            for version in range(1, 119):
                (migrations / f'{version:03d}.sql').touch()
            with (patch.object(base, 'preflight', return_value={'running': True}),
                  patch.object(base, 'digest', return_value='archive'),
                  patch.object(base, 'receipt'),
                  patch.object(base, 'prepare', return_value=candidate),
                  patch.object(base, 'preservation'),
                  patch.object(base, 'own_state', return_value={'running': True}),
                  patch.object(base, 'database_files', side_effect=[{'new'}, {'old'}]),
                  patch.object(base, 'database_code_reviewed', side_effect=ModuleNotFoundError),
                  patch.object(protected, 'activate', return_value={'status': 'published'}) as dispatch):
                config = dict(MODE, archive_sha256='archive', commit='candidate', baseline={})
                self.assertEqual(base.activate(config, work), {'status': 'published'})
                dispatch.assert_called_once_with(config, work, candidate, {'running': True})

    def test_the_review_pins_the_migration_to_the_exact_sources(self):
        sql = protected.previous.search.directory.ranking.capacity
        with (patch.object(base, 'reviewed_database') as reviewed,
              patch.object(base, 'verify_community_tables') as tables,
              patch.object(base, 'digest', return_value='same'),
              patch.object(sql, 'psql', return_value=b't')):
            protected.review(Path('candidate'), Path('live'))
        self.assertEqual(reviewed.call_args.args[2], {
            'before': protected.BEFORE, 'reviewed': protected.REVIEWED,
            "versions": 118, "previous_versions": 117})
        for commit in (protected.BEFORE, protected.REVIEWED):
            self.assertRegex(commit, r'^[0-9a-f]{40}$')
        self.assertIn('public_stickers', tables.call_args.args[0])

    def test_review_refuses_a_predecessor_that_already_has_the_tables(self):
        sql = protected.previous.search.directory.ranking.capacity
        with (patch.object(base, 'reviewed_database'),
              patch.object(base, 'verify_community_tables'),
              patch.object(base, 'digest', return_value='same'),
              patch.object(sql, 'psql', return_value=b'f'),
              self.assertRaisesRegex(RuntimeError, 'predecessor schema or accounting differs')):
            protected.review(Path('candidate'), Path('live'))

    def test_migration_must_preserve_rows_and_tables(self):
        checksums = list(range(1, 119))
        before = {'versions': checksums[:117], 'tables': {'public_profiles': 'original'}}
        after = {'versions': checksums, 'tables': before['tables']}
        sql = protected.previous.search.directory.ranking.capacity
        for snapshot, schema_ok in [(dict(after, tables={}), b't'), (after, b'f')]:
            with (patch.object(protected, 'snapshot', return_value=snapshot),
                  patch.object(base, 'attachment_versions', return_value=checksums),
                  patch.object(base, 'verify_community_tables'),
                  patch.object(sql, 'psql', return_value=schema_ok),
                  self.assertRaises(RuntimeError)):
                protected.verify_migration(Path('candidate'), before)
        with (patch.object(protected, 'snapshot', return_value=after),
              patch.object(base, 'attachment_versions', return_value=checksums),
              patch.object(base, 'verify_community_tables') as tables,
              patch.object(sql, 'psql', return_value=b't')):
            protected.verify_migration(Path('candidate'), before)
        self.assertEqual(tables.call_args.args[0], protected.TABLES + protected.NEW_TABLES)
        self.assertIn('tgrelid)=120', protected.COUNTER_CHECKS)
        self.assertIn('sources<>120', protected.GLOBAL_CHECK)

    def test_transition_requires_its_own_approval_flag_before_touching_workers(self):
        with (patch.object(protected.previous.background, 'verify_current') as workers,
              self.assertRaisesRegex(RuntimeError, 'explicit --protected-messages approval')):
            protected.activate({'video_stickers': True}, Path('work'), Path('candidate'), {})
        workers.assert_not_called()


if __name__ == '__main__':
    unittest.main()
