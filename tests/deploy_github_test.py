"""Reading CI results keeps working, and keeps the login private, in a private repository."""

import base64
import io
import sys
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'infra/staging'))
import deploy_github as github

SECRET = 'synthetic-token'


def refused(code):
    return urllib.error.HTTPError('https://api.github.com/', code, 'refused', {}, io.BytesIO())


class GitHubReadTests(unittest.TestCase):
    def read(self, *answers):
        with patch.object(github, 'fetch', side_effect=answers) as fetch, \
                patch.object(github, 'saved_login', return_value='login') as login:
            try:
                return github.read('owner', 'app', 'runs?x=1'), fetch.call_args_list, login.call_count
            except (RuntimeError, urllib.error.HTTPError) as error:
                return error, fetch.call_args_list, login.call_count

    def test_the_login_is_used_only_when_the_repository_is_hidden(self):
        result, _, logins = self.read(b'public')
        self.assertEqual((result, logins), (b'public', 0))
        result, calls, logins = self.read(refused(404), b'private')
        self.assertEqual((result, logins), (b'private', 1))
        self.assertEqual({call.args[0] for call in calls},
                         {'https://api.github.com/repos/owner/app/runs?x=1'})
        result, _, logins = self.read(refused(500))
        self.assertEqual((type(result), logins), (urllib.error.HTTPError, 0))

    def test_a_refused_login_stops_with_what_is_missing(self):
        result, _, _ = self.read(refused(404), refused(403))
        self.assertIsInstance(result, RuntimeError)
        self.assertIn('read access to Actions', str(result))

    def test_the_saved_login_comes_from_git_and_its_absence_stops(self):
        answer = SimpleNamespace(returncode=0, stdout=f'username=owner\npassword={SECRET}\n'.encode())
        with patch.object(github.subprocess, 'run', return_value=answer) as run:
            login = github.saved_login('owner', 'app')
        self.assertEqual(base64.b64decode(login).decode(), 'owner:' + SECRET)
        self.assertNotIn(SECRET, str(run.call_args))
        missing = SimpleNamespace(returncode=0, stdout=b'username=owner\npassword=\n')
        with patch.object(github.subprocess, 'run', return_value=missing), self.assertRaises(RuntimeError):
            github.saved_login('owner', 'app')

    def test_a_redirect_is_not_followed(self):
        self.assertIsNone(github.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://elsewhere.example/'))


if __name__ == '__main__':
    unittest.main()
