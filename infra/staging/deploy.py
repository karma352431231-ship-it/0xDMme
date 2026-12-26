"""Prepare an exact Git release locally and explicitly deploy only 0xDMme."""

import argparse
import base64
import hashlib
import io
import json
import lzma
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request

from deploy_remote import (MAX_ARCHIVE, MAX_MANIFEST_BYTES, digest, validate, valid_release_branch,
                           schema_transition_requested)
import deploy_sources as public_sources
import deploy_runtime as runtime
import deploy_request_limit as request_limits
import deploy_media_worker as media_worker
import deploy_capacity_proxy as capacity_proxy
import deploy_worker_boot as worker_boot
import deploy_target as deployment_target
import deploy_bootstrap as bootstrap
from deploy_python import ensure_python314

ROOT = Path(__file__).resolve().parents[2]
OWNER = 'karma352431231-ship-it'
ORIGIN = f'https://github.com/{OWNER}/0xDMme.git'
PRIVATE_ROOT = ROOT
LOCAL = ROOT / '.local/deployment'


def run(args, cwd=ROOT, timeout=30, environment=None):
    result = subprocess.run(args, cwd=cwd, capture_output=True, timeout=timeout,
                            env={**os.environ, 'GIT_TERMINAL_PROMPT': '0', **(environment or {})})
    if result.returncode:
        LOCAL.mkdir(parents=True, exist_ok=True, mode=0o700)
        log = LOCAL / 'last-command.log'
        log.write_bytes((result.stdout + result.stderr)[-65536:])
        log.chmod(0o600)
        raise RuntimeError('Command failed: ' + args[0] + '; details remain in .local/.')
    return result.stdout


def repository():
    if run(['git', 'remote', 'get-url', 'origin']).decode().strip() != ORIGIN:
        raise RuntimeError('Unexpected repository; deployment refused.')
    if run(['git', 'status', '--porcelain']).strip():
        raise RuntimeError('Commit reviewed changes before deployment.')
    branch = run(['git', 'symbolic-ref', '--short', 'HEAD']).decode().strip()
    revision = run(['git', 'rev-parse', 'HEAD']).decode().strip()
    if not valid_release_branch(branch):
        raise RuntimeError('An explicit main or codex branch is required.')
    remote = run(['git', '-c', f'credential.username={OWNER}', 'ls-remote', '--exit-code',
                  'origin', 'refs/heads/' + branch]).decode().split()
    if not remote or remote[0] != revision:
        raise RuntimeError('Push the exact reviewed commit first.')
    return revision, branch


def approved_ci_event(event, branch):
    # Task branches already run the same workflow on demand. Keep exact SHA,
    # branch, repository, workflow, conclusion and latest-run checks below.
    return event == 'push' or (event == 'workflow_dispatch' and branch.startswith('codex/'))


def require_ci(data, revision, branch):
    runs = data.get('workflow_runs', [])
    if not runs:
        raise RuntimeError('No CI run for this commit.')
    latest = max(runs, key=lambda r: r['id'])
    if (latest.get('head_sha') != revision or latest.get('head_branch') != branch or
            not approved_ci_event(latest.get('event'), branch) or latest.get('path') != '.github/workflows/check.yml' or
            latest.get('head_repository', {}).get('full_name') != OWNER + '/0xDMme' or
            latest.get('status') != 'completed' or latest.get('conclusion') != 'success'):
        raise RuntimeError('Latest exact-commit CI has not passed; activation refused.')
    return latest['html_url']


def ci(revision, branch):
    query = urllib.parse.urlencode({'head_sha': revision, 'branch': branch,
                                    'per_page': 10})
    request = urllib.request.Request(
        f'https://api.github.com/repos/{OWNER}/0xDMme/actions/workflows/check.yml/runs?' + query,
        headers={'Accept': 'application/vnd.github+json', 'User-Agent': '0xdmme-deploy'})
    with urllib.request.urlopen(request, timeout=20) as response:
        raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise RuntimeError('CI response budget exceeded.')
    return require_ci(json.loads(raw), revision, branch)


def git_file_digests(revision, *paths):
    exported = run(['git', 'archive', revision, *paths])
    with tarfile.open(fileobj=io.BytesIO(exported)) as archive:
        return {entry.name: hashlib.sha256(archive.extractfile(entry).read()).hexdigest()
                for entry in archive if entry.isfile()}


def cached_build(output, revision, branch):
    manifest_path, archive_path = output / 'manifest.json', output / 'build.tar.gz'
    if not manifest_path.exists() and not archive_path.exists():
        return None
    if any(p.is_symlink() or not p.is_file() for p in [manifest_path, archive_path]):
        raise RuntimeError('Incomplete/unsafe cached build; review this local artifact.')
    if manifest_path.stat().st_size > MAX_MANIFEST_BYTES or archive_path.stat().st_size > MAX_ARCHIVE:
        raise RuntimeError('Cached build budget exceeded.')
    manifest = json.loads(manifest_path.read_text())
    validate(manifest)
    if (manifest['commit'] != revision or manifest['branch'] != branch
            or archive_path.stat().st_size != manifest['archive_bytes']
            or digest(archive_path) != manifest['archive_sha256']):
        raise RuntimeError('Cached build commit/archive mismatch.')
    authored = git_file_digests(revision, 'src', 'infra', 'package.json', 'package-lock.json', '.nvmrc')
    if authored != {n:h for n,h in manifest['files'].items() if not n.startswith('dist/')}:
        raise RuntimeError('Cached build source manifest differs from Git.')
    if digest(ROOT / 'package-lock.json') != authored['package-lock.json']:
        raise RuntimeError('Development lockfile differs from exported commit.')
    with tarfile.open(archive_path) as archive:
        from deploy_remote import extract
        with tempfile.TemporaryDirectory(prefix='verify-', dir=output) as temporary:
            extract(archive, Path(temporary), ['dist'])
            actual = {str(p.relative_to(temporary)):digest(p) for p in Path(temporary).rglob('*') if p.is_file()}
    expected = {n:h for n,h in manifest['files'].items() if n.startswith('dist/') and n not in manifest.get('source_parts', [])}
    if actual != expected:
        raise RuntimeError('Cached build public assets differ from its manifest.')
    public_sources.verify_local(manifest, ROOT / public_sources.SOURCE_BLOB)
    return manifest, archive_path


def require_message_protection(web):
    # The build switch keeps its historical name; it includes the protected client,
    # which follows the server's answer. The library ships with notices and sources.
    for pattern in ['openmls-pilot.js', 'openmls-pilot.wasm', 'openmls-*-notices.txt',
                    'openmls-*-sources-*.tar.gz']:
        if len(list(web.glob(pattern))) != 1:
            raise RuntimeError('Message protection library absent; deployment refused.')


def prepare(revision, branch):
    output = LOCAL / revision
    LOCAL.mkdir(parents=True, exist_ok=True, mode=0o700)
    retained = [p for p in LOCAL.iterdir() if p.is_dir() and re.fullmatch(r'[a-f0-9]{40}', p.name)]
    if not output.exists() and len(retained) >= 16:
        raise RuntimeError('Local artifact budget reached; review old .local/deployment builds.')
    output.mkdir(parents=True, exist_ok=True, mode=0o700)
    cached = cached_build(output, revision, branch)
    if cached:
        return cached
    archive_path = output / 'build.tar.gz'
    manifest_path = output / 'manifest.json'
    with tempfile.TemporaryDirectory(prefix='build-', dir=LOCAL) as temporary:
        source = Path(temporary)
        exported = run(['git', 'archive', revision], timeout=30)
        with tarfile.open(fileobj=io.BytesIO(exported)) as archive:
            archive.extractall(source, filter='data')
        if digest(source / 'package-lock.json') != digest(ROOT / 'package-lock.json'):
            raise RuntimeError('Development lockfile differs from exported commit.')
        # Real directories are necessary: esbuild must report node_modules/... inputs
        # so frontendSource includes every bundled vendor source/license. Hardlinks
        # reuse immutable installed files without reinstalling/building on the VPS.
        shutil.copytree(ROOT / 'node_modules', source / 'node_modules',
                        copy_function=os.link, symlinks=True)
        run(['node', 'src/tools/build-web.ts'], cwd=source, timeout=60,
            environment={'OPENMLS_RECOVERY_TEST': '1'})
        require_message_protection(source / 'dist/web')
        runtime.stage(source, Path.home() / '.npm/_cacache')
        public_source = next((source / 'dist/web').glob('source-*.tar.gz'))
        with tarfile.open(public_source) as archive:
            if not any(n.startswith('node_modules/@scure/base/') for n in archive.getnames()):
                raise RuntimeError('Corresponding vendor sources absent; deployment refused.')
        files = {}
        for base in ['src', 'infra', 'dist']:
            for path in (source / base).rglob('*'):
                if path.is_symlink():
                    raise RuntimeError('Authored/build symlink rejected.')
                if path.is_file():
                    files[str(path.relative_to(source))] = digest(path)
        for name in ['package.json', 'package-lock.json', '.nvmrc']:
            files[name] = digest(source / name)
        with tarfile.open(archive_path, 'w:gz') as archive:
            archive.add(source / 'dist', arcname='dist',
                        filter=lambda info:None if info.name in public_sources.PARTS else info)
        script = next('/' + p.name for p in (source / 'dist/web').glob('app-*.js'))
        manifest = {'commit': revision, 'branch': branch, 'files': files, 'script': script,
                    'archive_bytes': archive_path.stat().st_size,
                    'archive_sha256': digest(archive_path), **public_sources.metadata(files)}
        validate(manifest)
        public_sources.verify_local(manifest, source / public_sources.SOURCE_BLOB)
        manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
        manifest_path.chmod(0o600)
        archive_path.chmod(0o600)
    return manifest, archive_path


def private_inputs(profile=None):
    directory = deployment_target.profile_directory(PRIVATE_ROOT, profile)
    for name in ['VPS_SSH_TARGET', 'VPS_DEPLOY_BASELINE.json']:
        run(['git', 'check-ignore', '--', str((directory / name).relative_to(PRIVATE_ROOT))], cwd=PRIVATE_ROOT)
    return (deployment_target.target(directory),
            deployment_target.preservation_baseline(directory, explicit=profile is not None))


def executor_code(config, *, tooling_files=None):
    modules = []
    names = ['deploy_sources', 'deploy_runtime', 'deploy_archive', 'deploy_reviewed_code', 'deploy_artifacts', 'deploy_remote', 'deploy_backup_io', 'deploy_engagement_backup', 'deploy_blocks45', 'deploy_request_limit', 'deploy_worker_layout', 'deploy_worker_readiness', 'deploy_background', 'deploy_worker_boot', 'deploy_profile_social', 'deploy_profile_description', 'deploy_group_links', 'deploy_post_tags', 'deploy_media_worker', 'deploy_social_controls', 'deploy_social_experience', 'deploy_discussion', 'deploy_mentions', 'deploy_message_changes', 'deploy_community_classification', 'deploy_public_upvotes', 'deploy_social_reactions', 'deploy_ranking_activity', 'deploy_chat_attachments', 'deploy_community_addresses', 'deploy_capacity_proxy', 'deploy_capacity_database', 'deploy_group_media_parts', 'deploy_snapshot_batches', 'deploy_account_rankings', 'deploy_profile_directory']
    names.insert(names.index('deploy_reviewed_code') + 1, 'deploy_database_code_review')
    # Explicit schema transitions must use their pinned migration review,
    # so they need runtime checks but no code-only approval catalog.
    if schema_transition_requested(config):
        names.remove('deploy_database_code_review')
    # Operational installers are explicit, mutually exclusive CLI modes.
    # Keep ordinary code publication within the existing source budget without
    # transporting an unused worker installer or directory migration. Later
    # invitation/search verifiers import the directory transition's contracts.
    # Proxy installers are needed only by their separately requested operations.
    # Capacity schema readers reuse table contracts without loading the installer.
    if 'capacity' not in config:
        names.remove('deploy_capacity_proxy')
    if 'capacity' not in config and 'request_limit' not in config:
        names.remove('deploy_request_limit')
    if 'media_worker' not in config:
        names.remove('deploy_media_worker')
    if not config.get('worker_boot'):
        names.remove('deploy_worker_boot')
    if not any(config.get(mode) is True for mode in
               ['profile_directory', 'contact_invitations', 'post_search', 'message_sync', 'community_games',
                'group_fences', 'share_counts', 'engagement', 'account_engagement', 'follow_notices',
                'follow_dates', 'visitor_retention', 'view_once', 'group_chat', 'group_pins',
                'notification_cursors', 'account_wallets', 'profile_mutes', 'public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers']):
        names.remove('deploy_profile_directory')
    if config.get('contact_invitations') is True:
        names.append('deploy_contact_invitations')
    if any(config.get(mode) is True for mode in ['post_search', 'message_sync', 'community_games', 'group_fences',
                                                 'share_counts', 'engagement', 'account_engagement',
                                                 'follow_notices', 'follow_dates', 'visitor_retention', 'view_once', 'group_chat', 'group_pins',
                                                 'notification_cursors', 'account_wallets', 'profile_mutes', 'public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers']):
        names.append('deploy_post_search')
    if config.get('message_sync') is True:
        names.append('deploy_message_sync')
    if config.get('community_games') is True:
        names.append('deploy_community_games')
    if config.get('group_fences') is True:
        names.append('deploy_group_fences')
    if config.get('share_counts') is True:
        names.append('deploy_post_share_counts')
    if config.get('engagement') is True:
        names.append('deploy_engagement')
    if config.get('account_engagement') is True:
        names.append('deploy_account_engagement')
    if config.get('follow_notices') is True:
        names.append('deploy_follow_notices')
    if any(config.get(name) is True for name in ['follow_dates', 'visitor_retention', 'view_once', 'group_chat', 'group_pins',
                                                'notification_cursors', 'account_wallets', 'profile_mutes', 'public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers']):
        names.append('deploy_follow_dates')
    if config.get('visitor_retention') is True:
        names.append('deploy_visitor_retention')
    if config.get('view_once') is True:
        names.append('deploy_view_once')
    if config.get('group_chat') is True:
        names.append('deploy_group_chat')
    if config.get('group_pins') is True:
        names.append('deploy_group_pins')
    if config.get('notification_cursors') is True:
        names.append('deploy_notification_cursors')
    if any(config.get(name) is True for name in ['account_wallets', 'profile_mutes', 'public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers']):
        names.append('deploy_account_wallets')
    if any(config.get(name) is True for name in ['profile_mutes', 'public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers']):
        names.append('deploy_profile_mutes')
    if any(config.get(name) is True for name in ['public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers']):
        names.append('deploy_public_stickers')
    if any(config.get(name) is True for name in ['post_photos', 'video_stickers']):
        names.append('deploy_post_photos')
    if config.get('video_stickers') is True:
        names.append('deploy_video_stickers')
    if config.get('protected_messages') is True:
        names.append('deploy_protected_messages')
    if config.get('community_stickers') is True:
        names.append('deploy_community_stickers')
    reviewed = config['files'] if tooling_files is None else tooling_files
    for name in names:
        path = ROOT / 'infra/staging' / (name + '.py')
        if digest(path) != reviewed.get('infra/staging/' + name + '.py'):
            raise RuntimeError('Deployment executor changed after the reviewed commit.')
        modules.append([name, path.read_text()])
    raw = json.dumps(modules, separators=(',', ':')).encode()
    if len(raw) > 256 * 1024:
        raise RuntimeError('Deployment executor source budget exceeded.')
    # systemd expands percent specifiers and dollar environment references in argv.
    # Neither reserved byte may occur in the transported Python source.
    # Standard-library XZ keeps the growing reviewed module set below the
    # unchanged SSH argv budget; authored-source and input budgets stay fixed.
    packed = base64.b85encode(lzma.compress(raw, preset=6)).decode().translate(str.maketrans('%$', '.,'))
    return ('import sys,types,json,base64,lzma\n'
            'modules=json.loads(lzma.decompress(base64.b85decode(' + repr(packed) + '.translate(str.maketrans(".,",chr(37)+chr(36))))))\n'
            'for name,source in modules:\n'
            ' m=types.ModuleType(name);sys.modules[name]=m;exec(source,m.__dict__)\n'
            'print(json.dumps(sys.modules["deploy_remote"].execute()))')


def remote(action, config, target, *, tooling_files=None):
    if tooling_files is not None and ('media_worker' not in config or action not in {'check', 'media-worker'}):
        raise RuntimeError('A separate reviewed executor is allowed only for a published media worker update.')
    code = executor_code(config, tooling_files=tooling_files)
    worker_paths = []
    if action == 'worker-boot' or (action == 'activate' and 'src/server/worker.ts' in config['files']):
        worker_paths = ['-p', 'TemporaryFileSystem=/tmp:rw,nosuid,nodev,noexec,size=16M',
                        '-p', 'Environment=TMPDIR=/tmp']
    proxy_properties = []
    if action == 'requests' or (action == 'activate' and 'capacity' in config):
        proxy_properties = ['-p', 'TemporaryFileSystem=/var/log/nginx:rw',
                            '-p', 'BindPaths=/dev/null:/run/nginx.pid']
    writable = '/var/lib/0xdmme/data'
    if action == 'worker-boot':
        # Directory access is needed for atomic rename of only the six constant own paths.
        writable += ' /etc/systemd/system'
    if action == 'activate' and 'src/server/worker.ts' in config['files']:
        writable += ' /etc/systemd/system/0xdmme-test.service.d'
    changes_media_worker = action == 'media-worker' or (action == 'activate' and 'media_worker' in config)
    if changes_media_worker:
        writable += ' ' + str(media_worker.DROPIN.parent)
    if action == 'requests' or (action == 'activate' and 'capacity' in config):
        writable += ' ' + str(request_limits.PROXY)
    command = shlex.join([
        'systemd-run', '--quiet', '--wait', '--pipe', '--collect',
        '--unit=0xdmme-deploy-' + action + '-' + config['commit'][:12],
        # No CPU/memory/process caps since 09/10/2026 (owner decision); swap stays
        # off so secrets never reach disk, and the run keeps its time limit.
        '--slice=xdmme-test.slice', '-p', 'MemorySwapMax=0', '-p', 'NoNewPrivileges=yes',
        '-p', 'ProtectSystem=strict', '-p', 'ProtectHome=yes',
        '-p', 'ReadWritePaths=' + writable,
        '-p', 'RuntimeMaxSec=240',
        *proxy_properties, *worker_paths, '/usr/bin/python3', '-c', code, action])
    if changes_media_worker:
        command = shlex.join(['/usr/bin/python3', '-B', '-c', media_worker.directory_setup()]) + ' && ' + command
    if len(command.encode()) > 64 * 1024:
        raise RuntimeError('Deployment SSH command budget exceeded before connecting.')
    result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
                             '-o', 'StrictHostKeyChecking=yes', target, command],
                            input=json.dumps(config).encode(), capture_output=True, timeout=250)
    log = LOCAL / config['commit'] / (action + '.log')
    log.write_bytes((result.stdout + result.stderr)[-65536:])
    log.chmod(0o600)
    if result.returncode:
        raise RuntimeError('Remote ' + action + ' failed; inspect .local/ before retrying.')
    return json.loads(result.stdout.decode().strip().splitlines()[-1])


def shared_private_workspace():
    # Worktrees retain access and evidence only in the original checkout.
    global PRIVATE_ROOT, LOCAL
    common = run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir']).decode().strip()
    PRIVATE_ROOT = Path(common).resolve().parent
    LOCAL = PRIVATE_ROOT / '.local/deployment'


def media_worker_review(config, profile):
    directory = deployment_target.profile_directory(PRIVATE_ROOT, profile)
    path = directory / 'VPS_MEDIA_WORKER_REVIEW.json'
    value = deployment_target.private_text(directory, path.name, 4096)
    run(['git', 'check-ignore', '--', str(path.relative_to(PRIVATE_ROOT))], cwd=PRIVATE_ROOT)
    config['media_worker'] = json.loads(value)
    media_worker.review(config)


def deploy_published_media_worker(revision, profile, published_commit, check):
    run(['git', 'merge-base', '--is-ancestor', published_commit, revision])
    ci(published_commit, 'main')
    manifest, _archive = prepare(published_commit, 'main')
    target, baseline = private_inputs(profile)
    config = dict(manifest, baseline=baseline)
    media_worker_review(config, profile)
    tooling = git_file_digests(revision, 'infra/staging')
    # The normal preflight proves that the remote Git ref and live release are
    # already at this commit. Keep the VPS ref and web process in place.
    checked = remote('check', config, target, tooling_files=tooling)
    print(json.dumps(checked), flush=True)
    if not checked.get('already_active'):
        raise RuntimeError('Media worker update requires the exact published release.')
    if not check:
        print(json.dumps(remote('media-worker', config, target, tooling_files=tooling)), flush=True)


def main():
    shared_private_workspace()
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--prepare', action='store_true', help='Prepare the exact-commit build locally only.')
    mode.add_argument('--check', action='store_true', help='Prepare, synchronize Git and verify; do not activate.')
    mode.add_argument('--activate', action='store_true', help='Run the explicitly approved own code deployment.')
    mode.add_argument('--bootstrap-check', action='store_true', help='Inspect an explicit empty target without installing or activating.')
    parser.add_argument('--request-limit', action='store_true',
                        help='Apply the separately approved 30 r/s site limit after code activation.')
    parser.add_argument('--media-worker', action='store_true',
                        help='Activate the separately reviewed own media bundle with this release.')
    parser.add_argument('--published-commit', metavar='SHA',
                        help='With --media-worker, update only the worker of this already published main commit.')
    parser.add_argument('--capacity', action='store_true', help='Activate the reviewed capacity schema and own proxy transition.')
    parser.add_argument('--worker-boot', action='store_true', help='Apply the separately reviewed own worker boot layout after code publication.')
    parser.add_argument('--profile-directory', action='store_true', help='Apply the separately approved 092→093 profile directory migration.')
    parser.add_argument('--contact-invitations', action='store_true', help='Apply the separately approved 093→094 contact invitation migration.')
    parser.add_argument('--post-search', action='store_true', help='Apply the separately approved 094→095 public post search index.')
    parser.add_argument('--message-sync', action='store_true', help='Apply the separately approved 095→096 incremental message synchronization transition.')
    parser.add_argument('--community-games', action='store_true', help='Apply the approved 096→097 Games topic constraint.')
    parser.add_argument('--group-fences', action='store_true', help='Apply the approved 097→098 finite group cut fence.')
    parser.add_argument('--share-counts', action='store_true', help='Apply the approved 098→099 public share count index.')
    parser.add_argument('--engagement', action='store_true', help='Activate the approved 099→102 engagement collection schema.')
    parser.add_argument('--account-engagement', action='store_true',
                        help='Apply the approved 102→103 account engagement fact at commit.')
    parser.add_argument('--follow-notices', action='store_true',
                        help='Apply the approved 103→104 follower notice table.')
    parser.add_argument('--follow-dates', action='store_true',
                        help='Apply the approved 104→105 dated follows.')
    parser.add_argument('--visitor-retention', action='store_true',
                        help='Apply the approved 105→106 visitor retention.')
    parser.add_argument('--view-once', action='store_true',
                        help='Apply the reviewed 106→107 single-delivery payload transition.')
    parser.add_argument('--group-chat', action='store_true',
                        help='Apply the reviewed 107→109 private group chat transition.')
    parser.add_argument('--group-pins', action='store_true',
                        help='Apply the owner-approved 109→110 pinned group messages.')
    parser.add_argument('--notification-cursors', action='store_true',
                        help='Apply the owner-approved 110→111 conversation notification cursors.')
    parser.add_argument('--account-wallets', action='store_true',
                        help='Apply the reviewed 111→113 extra sign-in wallets and session wallet.')
    parser.add_argument('--profile-mutes', action='store_true',
                        help='Apply the owner-approved 113→114 public profile mutes.')
    parser.add_argument('--public-stickers', action='store_true',
                        help='Apply the reviewed 114→115 public stickers and packs.')
    parser.add_argument('--post-photos', action='store_true',
                        help='Apply the reviewed 115→116 ten photos per post.')
    parser.add_argument('--video-stickers', action='store_true',
                        help='Apply the reviewed 116→117 video stickers.')
    parser.add_argument('--protected-messages', action='store_true',
                        help='Apply the reviewed 117→118 protected message storage, unused until switched on.')
    parser.add_argument('--community-stickers', action='store_true',
                        help='Apply the reviewed 118→119 DM setting and community sticker packs.')
    args = parser.parse_args()
    profile = os.environ.get('OXDMME_DEPLOY_TARGET_PROFILE')
    if args.published_commit is not None:
        if (not profile or not args.media_worker or not (args.check or args.activate)
                or not re.fullmatch(r'[a-f0-9]{40}', args.published_commit)
                or any(value for name, value in vars(args).items()
                       if name not in {'activate', 'check', 'media_worker', 'published_commit'})):
            parser.error('A published commit requires a separate --media-worker --check or --activate and an explicit target.')
    if profile is not None:
        global LOCAL
        LOCAL = deployment_target.profile_directory(PRIVATE_ROOT, profile) / 'deployment'
        # The owner approved 102→103 on the explicit target on 01/11/2026 and
        # 103→104 on 05/11/2026, 104→105 on 06/11/2026 and 105→106 on
        # 08/11/2026, and 109→110 group pins on 12/11/2026. The 111→113
        # account wallets review was prepared on 17/11/2026 at the owner's
        # request; running it still needs the owner's activation command.
        # The owner approved 113→114 profile mutes on 20/11/2026.
        # The 114→115 public stickers review was prepared on 24/11/2026;
        # running it still needs the owner's activation command.
        # The 115→116 ten post photos review was prepared on 25/11/2026 at
        # the owner's request; running it still needs the activation command.
        # The owner approved the 116→117 video stickers migration on
        # 26/11/2026; running it still needs the activation command.
        # The 117→118 protected message storage review was prepared on
        # 25/12/2026 at the owner's request; running it still needs the
        # activation command.
        # The 118→119 DM setting and community stickers review was prepared on
        # 26/12/2026; running it still needs the owner's activation command.
        # Every other transition still needs its own review there.
        allowed = {'prepare', 'check', 'activate', 'bootstrap_check', 'account_engagement',
                   'follow_notices', 'follow_dates', 'visitor_retention', 'view_once', 'group_chat', 'group_pins',
                   'notification_cursors', 'account_wallets', 'profile_mutes', 'public_stickers', 'post_photos', 'video_stickers', 'protected_messages', 'community_stickers'}
        if args.published_commit:
            allowed.update({'media_worker', 'published_commit'})
        if any(value for name, value in vars(args).items() if name not in allowed):
            parser.error('Explicit targets require separately prepared operational transition reviews.')
    if args.group_chat and any(vars(args)[name] for name in vars(args)
                                 if name not in ['group_chat', 'check', 'activate']):
        parser.error('Group chat requires its separate --check or --activate release.')
    if args.group_pins and any(vars(args)[name] for name in vars(args)
                                 if name not in ['group_pins', 'check', 'activate']):
        parser.error('Group pins require their separate --check or --activate release.')
    if args.notification_cursors and any(vars(args)[name] for name in vars(args)
                                         if name not in ['notification_cursors', 'check', 'activate']):
        parser.error('Notification cursors require their separate --check or --activate release.')
    if args.account_wallets and any(vars(args)[name] for name in vars(args)
                                    if name not in ['account_wallets', 'check', 'activate']):
        parser.error('Account wallets require their separate --check or --activate release.')
    if args.profile_mutes and any(vars(args)[name] for name in vars(args)
                                  if name not in ['profile_mutes', 'check', 'activate']):
        parser.error('Profile mutes require their separate --check or --activate release.')
    if args.public_stickers and any(vars(args)[name] for name in vars(args)
                                    if name not in ['public_stickers', 'check', 'activate']):
        parser.error('Public stickers require their separate --check or --activate release.')
    if args.post_photos and any(vars(args)[name] for name in vars(args)
                                if name not in ['post_photos', 'check', 'activate']):
        parser.error('Ten post photos require their separate --check or --activate release.')
    if args.video_stickers and any(vars(args)[name] for name in vars(args)
                                   if name not in ['video_stickers', 'check', 'activate']):
        parser.error('Video stickers require their separate --check or --activate release.')
    if args.protected_messages and any(vars(args)[name] for name in vars(args)
                                       if name not in ['protected_messages', 'check', 'activate']):
        parser.error('Protected messages require their separate --check or --activate release.')
    if args.community_stickers and any(vars(args)[name] for name in vars(args)
                                       if name not in ['community_stickers', 'check', 'activate']):
        parser.error('Community stickers require their separate --check or --activate release.')
    if args.view_once and any(vars(args)[name] for name in vars(args)
                                if name not in ['view_once', 'check', 'activate']):
        parser.error('View-once messages require their separate --check or --activate release.')
    if args.bootstrap_check and profile is None:
        parser.error('First-install inspection requires an explicit private target profile.')
    if args.engagement and any(vars(args)[name] for name in vars(args)
                               if name not in ['engagement', 'check', 'activate']):
        parser.error('Metric collection requires its separate --check or --activate release.')
    if args.account_engagement and any(vars(args)[name] for name in vars(args)
                                       if name not in ['account_engagement', 'check', 'activate']):
        parser.error('The account fact change requires its separate --check or --activate release.')
    if args.follow_notices and any(vars(args)[name] for name in vars(args)
                                   if name not in ['follow_notices', 'check', 'activate']):
        parser.error('Follower notices require their separate --check or --activate release.')
    if args.follow_dates and any(vars(args)[name] for name in vars(args)
                                 if name not in ['follow_dates', 'check', 'activate']):
        parser.error('Dated follows require their separate --check or --activate release.')
    if args.visitor_retention and any(vars(args)[name] for name in vars(args)
                                      if name not in ['visitor_retention', 'check', 'activate']):
        parser.error('Visitor retention requires its separate --check or --activate release.')
    if args.share_counts and (args.prepare or args.group_fences or args.community_games or args.message_sync or args.post_search or args.contact_invitations or args.profile_directory or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Share counts require their separate --check or --activate release.')
    if args.group_fences and (args.prepare or args.community_games or args.message_sync or args.post_search or args.contact_invitations or args.profile_directory or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Group message fences require their separate --check or --activate release.')
    if args.community_games and (args.prepare or args.message_sync or args.post_search or args.contact_invitations or args.profile_directory or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Games catalog requires its separate --check or --activate release.')
    if args.message_sync and (args.prepare or args.post_search or args.contact_invitations or args.profile_directory or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Message synchronization requires its separate --check or --activate release.')
    if args.post_search and (args.prepare or args.contact_invitations or args.profile_directory or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Post search requires its separate --check or --activate release.')
    if args.contact_invitations and (args.prepare or args.profile_directory or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Contact invitations require their separate --check or --activate release.')
    if args.profile_directory and (args.prepare or args.capacity or args.request_limit or args.media_worker or args.worker_boot):
        parser.error('Profile directory requires its separate --check or --activate release.')
    if args.worker_boot and (args.prepare or args.capacity or args.request_limit or args.media_worker):
        parser.error('Worker boot requires its separate --check or --activate release.')
    if (args.request_limit or args.media_worker or args.capacity) and args.prepare:
        parser.error('Operational adjustments require --check or --activate.')
    if args.capacity and (args.request_limit or args.media_worker):
        parser.error('Verify the capacity transition before a separate media/request-limit release.')
    revision, branch = repository()
    proof = ci(revision, branch)
    if args.published_commit is not None:
        deploy_published_media_worker(revision, profile, args.published_commit, args.check)
        return
    if args.bootstrap_check:
        target, _baseline = private_inputs(profile)
        print(run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
                   '-o', 'StrictHostKeyChecking=yes', target,
                   shlex.join(['/usr/bin/python3', '-c', bootstrap.remote_source()])], timeout=40).decode())
        return
    manifest, archive = prepare(revision, branch)
    if args.prepare:
        print(json.dumps({'prepared': True, 'commit': revision, 'ci': proof, 'activated': False}))
        return
    target, baseline = private_inputs(profile)
    config = dict(manifest, baseline=baseline)
    if args.engagement:
        config['engagement'] = True
    if args.account_engagement:
        config['account_engagement'] = True
    if args.follow_notices:
        config['follow_notices'] = True
    if args.follow_dates:
        config['follow_dates'] = True
    if args.visitor_retention:
        config['visitor_retention'] = True
    if args.view_once:
        config['view_once'] = True
    if args.group_chat:
        config['group_chat'] = True
    if args.group_pins:
        config['group_pins'] = True
    if args.notification_cursors:
        config['notification_cursors'] = True
    if args.account_wallets:
        config['account_wallets'] = True
    if args.profile_mutes:
        config['profile_mutes'] = True
    if args.public_stickers:
        config['public_stickers'] = True
    if args.post_photos:
        config['post_photos'] = True
    if args.video_stickers:
        config['video_stickers'] = True
    if args.protected_messages:
        config['protected_messages'] = True
    if args.community_stickers:
        config['community_stickers'] = True
    if args.share_counts:
        config['share_counts'] = True
    if args.group_fences:
        config['group_fences'] = True
    if args.community_games:
        config['community_games'] = True
    if args.message_sync:
        config['message_sync'] = True
    if args.post_search:
        config['post_search'] = True
    if args.contact_invitations:
        config['contact_invitations'] = True
    if args.profile_directory:
        config['profile_directory'] = True
    if args.media_worker:
        media_worker_review(config, profile)
    if args.capacity:
        path = PRIVATE_ROOT / '.local/VPS_CAPACITY_REVIEW.json'
        if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077 or path.stat().st_size > 2 * capacity_proxy.MAX_CONFIG + 2048:
            raise RuntimeError('Private capacity review missing or unsafe.')
        run(['git', 'check-ignore', '--', str(path.relative_to(PRIVATE_ROOT))], cwd=PRIVATE_ROOT)
        config['capacity'] = json.loads(path.read_text())
        capacity_proxy.validate(config)
    if args.request_limit:
        review = PRIVATE_ROOT / '.local/VPS_REQUEST_LIMIT_REVIEW.json'
        if review.is_symlink() or not review.is_file() or review.stat().st_mode & 0o077:
            raise RuntimeError('Private request-limit review missing or permissions too broad.')
        run(['git', 'check-ignore', '--', str(review.relative_to(PRIVATE_ROOT))], cwd=PRIVATE_ROOT)
        if review.stat().st_size > 2 * request_limits.MAX_CONFIG + 2048:
            raise RuntimeError('Private request-limit review exceeded budget.')
        config['request_limit'] = json.loads(review.read_text())
        request_limits.validate(config['request_limit'])
    if args.worker_boot:
        worker_boot.configure(config, PRIVATE_ROOT)
    # Existing source-sync contract checks clean tree, canonical remote and exact SHA.
    run([sys.executable, 'infra/staging/sync-git.py'], timeout=150)
    checked = remote('check', config, target)
    print(json.dumps(checked), flush=True)
    if args.check:
        return
    if checked.get('already_active'):
        if args.request_limit:
            print(json.dumps(remote('requests', config, target)))
        if args.worker_boot:
            print(json.dumps(remote('worker-boot', config, target)))
        return
    repository()  # Refuse a changed checkout/branch before sending the build.
    if run(['git', 'rev-parse', 'HEAD']).decode().strip() != revision:
        raise RuntimeError('Commit changed during release preparation.')
    remote('receive', dict(config, archive=base64.b64encode(archive.read_bytes()).decode()), target)
    result = remote('activate', config, target)
    print(json.dumps(result))
    if args.request_limit:
        print(json.dumps(remote('requests', config, target)))
    if args.worker_boot:
        print(json.dumps(remote('worker-boot', config, target)))


if __name__ == '__main__':
    try:
        ensure_python314(__file__)
        main()
    except Exception as error:
        print(json.dumps({'deployment_failed': True, 'error_type': type(error).__name__,
                          'message': str(error) if isinstance(error, RuntimeError)
                          else 'Private error; inspect .local/ logs before retrying.'}))
        raise SystemExit(1)
