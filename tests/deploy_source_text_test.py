"""Exact code-only source text release; never approve a schema/runtime delta."""
import unittest
from unittest.mock import patch
import deploy_pipeline_test as fixtures
import deploy_database_code_review as reviewed_code

remote = fixtures.remote
backups = fixtures.backups


class CommitExports(dict):
    """Exports for one review's commits. Another review of the same module set
    may be tried too; commits outside this case export no files, so they never
    match a real tree."""
    def __missing__(self, sha):
        return {}


class SourceTextReviewTests(unittest.TestCase):
    before = reviewed_code.SOURCE_TEXT_BEFORE
    reviewed = reviewed_code.SOURCE_TEXT_REVIEWED
    review_modules = reviewed_code.SOURCE_TEXT_MODULES

    def setUp(self):
        fixture = fixtures.CommunityFeedCodeTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        self.live, self.candidate = fixture.live, fixture.candidate
        for name in ['communities.ts', 'community-discovery.ts']:
            (self.candidate / 'src/server/database' / name).write_bytes(
                (self.live / 'src/server/database' / name).read_bytes())
        self.modules = sorted(self.review_modules)
        for name in self.modules:
            (self.live / 'src/server/database' / name).write_text('existing text')
            (self.candidate / 'src/server/database' / name).write_text('reviewed text')
        self.exports = {self.before: fixture.export(self.live),
                        self.reviewed: fixture.export(self.candidate)}

    def test_exact_complete_sources_use_code_compatibility_without_schema_review(self):
        with (patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]),
              patch.object(remote, 'run', return_value=b'v24.14.0'),
              patch.object(remote, 'database_review') as migration):
            remote.compatibility(self.candidate, self.live)
            migration.assert_not_called()
            self.assertTrue(remote.database_code_reviewed(self.candidate, self.live))

    def test_every_changed_module_and_predecessor_must_match_the_review(self):
        for name in [self.modules[0], self.modules[len(self.modules) // 2], self.modules[-1]]:
            with self.subTest(module=name):
                path = self.candidate / 'src/server/database' / name
                before = path.read_bytes()
                path.write_text('unreviewed mutation')
                try:
                    with patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]):
                        self.assertFalse(remote.database_code_reviewed(self.candidate, self.live))
                finally:
                    path.write_bytes(before)
        path = self.live / 'src/server/database' / self.modules[-1]
        path.write_text('different live predecessor')
        with patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]):
            self.assertFalse(remote.database_code_reviewed(self.candidate, self.live))

    def test_extra_module_or_migration_change_is_not_code_only(self):
        directory = self.candidate / 'src/server/database'
        for name in ['unreviewed.ts', 'migrations/093-unreviewed.sql']:
            with self.subTest(path=name):
                path = directory / name
                path.write_text('unreviewed source or schema')
                try:
                    with patch.object(backups, 'git_export', side_effect=lambda sha: self.exports[sha]):
                        self.assertFalse(remote.database_code_reviewed(self.candidate, self.live))
                finally:
                    path.unlink()


class RuntimeDiagnosticsReviewTests(SourceTextReviewTests):
    before = reviewed_code.RUNTIME_DIAGNOSTICS_BEFORE
    reviewed = reviewed_code.RUNTIME_DIAGNOSTICS_REVIEWED
    review_modules = reviewed_code.RUNTIME_DIAGNOSTICS_MODULES


class CommunityUploadReviewTests(SourceTextReviewTests):
    before = reviewed_code.COMMUNITY_UPLOAD_BEFORE
    reviewed = reviewed_code.COMMUNITY_UPLOAD_REVIEWED
    review_modules = reviewed_code.COMMUNITY_UPLOAD_MODULES

    def setUp(self):
        super().setUp()
        for name in self.review_modules - {'index.ts'}:
            path = 'src/server/database/' + name
            (self.live / path).unlink()
            self.exports[self.before].pop(path)


class ProtectedMessagingReviewTests(SourceTextReviewTests):
    before = reviewed_code.PROTECTED_MESSAGING_BEFORE
    reviewed = reviewed_code.PROTECTED_MESSAGING_REVIEWED
    review_modules = reviewed_code.PROTECTED_MESSAGING_MODULES

    def setUp(self):
        super().setUp()
        for name in ('direct-message-relation.ts', 'group-view-once-protected.ts',
                     'linked-ephemerals.ts', 'protected-daily.ts', 'protected-status.ts',
                     'view-once-protected.ts'):
            path = 'src/server/database/' + name
            (self.live / path).unlink()
            self.exports[self.before].pop(path)


class ProtectedAdmissionReviewTests(SourceTextReviewTests):
    before = reviewed_code.PROTECTED_ADMISSION_BEFORE
    reviewed = reviewed_code.PROTECTED_ADMISSION_REVIEWED
    review_modules = reviewed_code.PROTECTED_ADMISSION_MODULES


class BlockRuleReviewTests(SourceTextReviewTests):
    before = reviewed_code.BLOCK_RULE_BEFORE
    reviewed = reviewed_code.BLOCK_RULE_REVIEWED
    review_modules = reviewed_code.BLOCK_RULE_MODULES
