"""Read-only GitHub API access for the publisher, for a public or private repository."""

import base64
import os
import subprocess
import urllib.error
import urllib.request

API = 'https://api.github.com/'
MAX_RESPONSE = 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The saved login goes only to the address below, never to a redirect."""

    def redirect_request(self, *_):
        return None


def saved_login(owner, repository):
    """The login Git already uses to push this repository, read when needed.

    It stays in memory: never printed, logged or passed as an argument.
    """
    request = f'protocol=https\nhost=github.com\npath={owner}/{repository}.git\nusername={owner}\n\n'
    result = subprocess.run(['git', 'credential', 'fill'], input=request.encode(), capture_output=True,
                            timeout=30, env={**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'GIT_ASKPASS': 'true'})
    fields = dict(line.split('=', 1) for line in result.stdout.decode().splitlines() if '=' in line)
    if result.returncode or not fields.get('password'):
        raise RuntimeError('No saved GitHub login for this repository; push once from this computer first.')
    return base64.b64encode(f"{owner}:{fields['password']}".encode()).decode()


def fetch(url, login=None):
    headers = {'Accept': 'application/vnd.github+json', 'User-Agent': '0xdmme-deploy'}
    if login:
        headers['Authorization'] = 'Basic ' + login
    opener = urllib.request.build_opener(NoRedirect)
    with opener.open(urllib.request.Request(url, headers=headers), timeout=20) as response:
        raw = response.read(MAX_RESPONSE + 1)
    if len(raw) > MAX_RESPONSE:
        raise RuntimeError('CI response budget exceeded.')
    return raw


def read(owner, repository, path):
    """GitHub hides a private repository behind 404; only then is the login used."""
    url = f'{API}repos/{owner}/{repository}/{path}'
    try:
        return fetch(url)
    except urllib.error.HTTPError as error:
        if error.code != 404:
            raise
    try:
        return fetch(url, saved_login(owner, repository))
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'GitHub refused the saved login ({error.code}); '
                           'it needs read access to Actions of this repository.') from None
