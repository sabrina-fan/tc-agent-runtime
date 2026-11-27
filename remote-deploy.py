#!/usr/bin/env python3
"""只替换已登记三端。默认只读预检；不接受任意 PID、端口或容器通配符。"""
import argparse
import copy
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import time
import urllib.parse

SERVICES = {
    'management': ('scrm-main-platform', [12144, 12145], {'SCRM_STUDIO_PORT': '12144', 'SCRM_QA_PORT': '12145'}),
    'platform': ('scrm-main-platform-trial', [12146], {'SCRM_PLATFORM_PORT': '12146'}),
    'studio': ('scrm-public-studio-trial-candidate', [12148], {'SCRM_PLATFORM_STUDIO_PORT': '12148', 'SCRM_STUDIO_PLATFORM_URL': 'http://127.0.0.1:12146'}),
}
CHECKS = [(12144, '/', None), (12145, '/health', 'ok'), (12146, '/health', 'ok'),
          (12146, '/ready', 'ready'), (12148, '/', None), (12148, '/api/agents', None)]


def run(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True, timeout=60, **kwargs).stdout.strip()


def inspect(name):
    return json.loads(run(['docker', 'inspect', name]))[0]


def trusted_hook(filename):
    p = Path(filename)
    if not p.is_absolute() or not p.is_file() or not os.access(p, os.X_OK):
        raise RuntimeError('BACKUP_HOOK must be an existing executable absolute path')
    if p.resolve() != p:
        raise RuntimeError('BACKUP_HOOK cannot contain symlinks')
    for item in [p, *p.parents]:
        s = item.stat()
        if s.st_uid != 0 or s.st_mode & 0o022:
            raise RuntimeError('BACKUP_HOOK and every parent must be root-owned, not group/world writable')
    return str(p)


def listeners(port):
    result = run(['ss', '-H', '-ltnp', f'sport = :{port}'])
    if not result:
        return set()
    pids = set(map(int, re.findall(r'pid=(\d+)', result)))
    if not pids:
        raise RuntimeError(f'Port {port} is occupied but owner PID is not visible; abort')
    return pids


def container_pids(identifier):
    return set(int(x.strip()) for x in run(['docker', 'top', identifier, '-eo', 'pid']).splitlines()[1:] if x.strip())


def assert_owned_ports(old):
    ownership = {}
    for role, data in old.items():
        ownership[role] = container_pids(data['Id']) if data['State']['Running'] else set()
    for role, (_, ports, _) in SERVICES.items():
        for port in ports:
            pids = listeners(port)
            if pids - ownership[role]:
                raise RuntimeError(f'Port {port} belongs to another or unverified service; refusing to kill it')
            print(f'PORT {port}: ' + ('owned by expected service' if pids else 'free'), flush=True)


def check_old(old):
    for role, (name, _, expected) in SERVICES.items():
        data = old[role]
        if data['Name'] != '/' + name or data['HostConfig']['NetworkMode'] != 'host':
            raise RuntimeError(f'{role}: expected exact existing name and host networking')
        if data['State'].get('Paused') or data['HostConfig'].get('AutoRemove'):
            raise RuntimeError(f'{role}: paused/auto-remove containers are not supported')
        entry = {'management': 'studio-server.ts', 'platform': 'platform-server.ts', 'studio': 'platform-studio.ts'}[role]
        if data['Config'].get('Cmd') != ['node', '--import', 'tsx', 'src/' + entry]:
            raise RuntimeError(f'{role}: existing container command does not identify the expected service')
        env = dict(x.split('=', 1) for x in data['Config'].get('Env', []) if '=' in x)
        for key, value in expected.items():
            if env.get(key) != value:
                raise RuntimeError(f'{role}: expected {key} not explicitly configured; provision before deployment')
        if any(m.get('Destination', '').startswith('/app/scrm/runtime/src') for m in data['Mounts']):
            raise RuntimeError(f'{role}: legacy source mount is forbidden for image releases')
        if any(m.get('Type') != 'bind' for m in data['Mounts']):
            raise RuntimeError(f'{role}: template only supports explicit bind mounts; provision named/anonymous volumes separately')
        if data['HostConfig'].get('VolumesFrom') or data['HostConfig'].get('ContainerIDFile'):
            raise RuntimeError(f'{role}: inherited volumes/container ID files require a dedicated migration plan')
        if data['Config'].get('Volumes'):
            raise RuntimeError(f'{role}: implicit image volumes require a dedicated migration plan')
        for key in ['PidMode', 'IpcMode']:
            if str(data['HostConfig'].get(key, '')).startswith('container:'):
                raise RuntimeError(f'{role}: shared container namespaces are not supported')
    assert_owned_ports(old)


class DockerConnection(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(60)
        self.sock.connect('/var/run/docker.sock')


def create_container(name, body):
    connection = DockerConnection('localhost')
    try:
        connection.request('POST', '/v1.41/containers/create?name=' + urllib.parse.quote(name, safe=''),
                           json.dumps(body), {'Content-Type': 'application/json'})
        response = connection.getresponse()
        payload = json.loads(response.read())
        if response.status != 201:
            # Docker 原始响应可能包含环境/挂载信息，不回显。
            raise RuntimeError(f'Docker create failed: HTTP {response.status}')
        return payload['Id']
    finally:
        connection.close()


def probe(port, path, expected):
    # 绕过系统代理，禁止跟随重定向，不接受登录页或外部目标代替本机结果。
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        connection.request('GET', path)
        response = connection.getresponse()
        body = response.read(2 * 1024 * 1024)
        if response.status != 200:
            return False
        if expected:
            return json.loads(body).get('status') == expected
        if path == '/':
            return 'text/html' in (response.getheader('Content-Type') or '') and bool(body)
        return 'application/json' in (response.getheader('Content-Type') or '') and isinstance(json.loads(body), (dict, list))
    except (OSError, ValueError):
        return False
    finally:
        connection.close()


def verify_archive(incoming):
    expected = {'images.tar.gz', 'manifest.json'}
    seen = set()
    for line in (incoming / 'SHA256SUMS').read_text().splitlines():
        digest, name = line.split('  ', 1)
        if name not in expected or name in seen or not re.fullmatch(r'[a-f0-9]{64}', digest):
            raise RuntimeError('Invalid checksum manifest')
        seen.add(name)
        with (incoming / name).open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
                raise RuntimeError('Artifact checksum mismatch: ' + name)
    if seen != expected:
        raise RuntimeError('Missing artifact checksum')


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--incoming', type=Path, required=True)
    p.add_argument('--root', type=Path, required=True)
    p.add_argument('--release', required=True)
    p.add_argument('--backup-hook', required=True)
    p.add_argument('--execute', action='store_true')
    args = p.parse_args()
    if os.geteuid() != 0:
        p.error('Run via sudo -n as root to reliably identify every port owner')
    if not re.fullmatch(r'[a-f0-9]{12}-[0-9]+', args.release):
        p.error('Invalid release ID')
    if str(args.root) != '/data/tc-agent-runtime-jenkins':
        p.error('Unexpected deployment root')
    # 部署锁放在管理员预建目录；预检也不创建目录或改运行配置。
    if not args.root.is_dir() or args.root.is_symlink():
        p.error('Administrator must precreate the controlled root directory')
    root_stat = args.root.stat()
    if root_stat.st_uid != 0 or root_stat.st_mode & 0o077:
        p.error('Deployment root must be root-owned mode 0700')
    hook = trusted_hook(args.backup_hook)
    verify_archive(args.incoming)
    manifest = json.loads((args.incoming / 'manifest.json').read_text())
    if manifest.get('release') != args.release or not re.fullmatch(r'[a-f0-9]{40}', manifest.get('revision', '')):
        p.error('Release manifest revision mismatch')
    if set(manifest.get('images', {})) != set(SERVICES):
        p.error('Expected exactly three images')
    for role, item in manifest['images'].items():
        if item['tag'] != f'local/tc-runtime-{role}:{args.release}' or not re.fullmatch(r'sha256:[a-f0-9]{64}', item['imageId']):
            p.error('Invalid image identity')
    old = {role: inspect(name) for role, (name, _, _) in SERVICES.items()}
    check_old(old)
    print('PREFLIGHT PASS: same-service ownership, four ports and archive checks verified', flush=True)
    if not args.execute:
        print('PLAN ONLY: no containers stopped, images loaded or services started')
        return
    os.umask(0o077)
    with (args.root / 'deploy.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # 获取锁之后再次检查，防止预检与切换之间环境改变。
        old = {role: inspect(name) for role, (name, _, _) in SERVICES.items()}
        check_old(old)
        release_dir = args.root / args.release
        release_dir.mkdir(mode=0o700)
        (release_dir / 'private-inspect.json').write_text(json.dumps(old))
        (release_dir / 'manifest.json').write_text(json.dumps(manifest, indent=2))
        # 大镜像导入允许更长时间；不使用run()的60秒短命令上限。
        loaded = subprocess.run(['docker', 'load', '-i', str(args.incoming / 'images.tar.gz')],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=600)
        if loaded.returncode != 0:
            raise RuntimeError('Docker image import failed; old services are untouched')
        for role, image in manifest['images'].items():
            actual = json.loads(run(['docker', 'image', 'inspect', image['tag']]))[0]
            if actual['Id'] != image['imageId'] or (actual['Config'].get('Labels') or {}).get('org.opencontainers.image.revision') != manifest['revision']:
                raise RuntimeError('Loaded image/revision does not match manifest')
            if actual['Config'].get('Cmd') != image['command']:
                raise RuntimeError('Loaded image entrypoint mismatch')
        renamed, created, stopped = {}, {}, []
        started_new = False
        try:
            # 先关自动拉起，再发TERM；docker stop -t30超时后只对该容器强制终止。
            for role, data in old.items():
                stopped.append(role)
                run(['docker', 'update', '--restart=no', data['Id']])
                if data['State']['Running']:
                    run(['docker', 'stop', '--time', '30', data['Id']])
            for _, ports, _ in SERVICES.values():
                for port in ports:
                    if listeners(port):
                        raise RuntimeError(f'Port {port} still occupied after stopping old containers; abort')
            # 管理员脚本必须校验其他写入者也已停写，并产出SQLite/DuckDB及PG一致备份。
            # stdout/stderr仅保存在root受控文件，不打印凭据/原始数据到Jenkins。
            with (release_dir / 'private-backup.log').open('w') as output:
                result = subprocess.run([hook, str(release_dir)], stdout=output, stderr=output, timeout=1800)
            marker = release_dir / 'backup-ok.json'
            if result.returncode != 0 or not marker.is_file():
                raise RuntimeError('Backup hook failed or did not create backup-ok.json')
            backup = json.loads(marker.read_text())
            if backup.get('consistent') is not True or backup.get('restoreVerified') is not True or not backup.get('artifacts'):
                raise RuntimeError('Backup/restore verification not confirmed')
            for role, data in old.items():
                name = SERVICES[role][0]
                previous = name + '-old-' + args.release
                run(['docker', 'rename', data['Id'], previous])
                renamed[role] = previous
                cfg = copy.deepcopy(data['Config'])
                for key in ['Hostname', 'Domainname', 'MacAddress', 'NetworkDisabled']:
                    cfg.pop(key, None)
                cfg['Image'] = manifest['images'][role]['imageId']
                cfg['Cmd'] = manifest['images'][role]['command']
                cfg['Labels'] = {**(cfg.get('Labels') or {}), 'cn.tctazhuyi.jenkins.release': args.release,
                                 'org.opencontainers.image.revision': manifest['revision']}
                cfg['HostConfig'] = copy.deepcopy(data['HostConfig'])
                # 继承原始restart策略，而非上方临时改为no的现场值。
                created[role] = create_container(name, cfg)
            # 一旦尝试启动新版本，可能发生数据初始化，后续失败不自动重启旧写入者。
            for role in ['platform', 'management', 'studio']:
                started_new = True
                run(['docker', 'start', created[role]])
            deadline = time.monotonic() + 120
            pending = set(CHECKS)
            while pending and time.monotonic() < deadline:
                pending = {item for item in CHECKS if not probe(*item)}
                if pending:
                    # 有界就绪等待，不是对失败部署/模型的自动重试。
                    time.sleep(2)
            if pending:
                raise RuntimeError('Read-only readiness checks timed out')
            for role, identifier in created.items():
                data = inspect(identifier)
                if not data['State']['Running'] or data['RestartCount'] != 0:
                    raise RuntimeError('Container exited or restarted during verification')
            safe = {'status': 'deployed', 'revision': manifest['revision'], 'release': args.release,
                    'images': manifest['images'], 'previousContainers': renamed,
                    'checks': [{'port': port, 'path': path, 'status': 200} for port, path, _ in CHECKS],
                    'businessAcceptance': 'not-run'}
            (release_dir / 'result.json').write_text(json.dumps(safe, indent=2))
            print(f'DEPLOYED {manifest["revision"]}; result: {release_dir}/result.json')
        except Exception:
            failure_path = release_dir / 'failure.json'
            failure = {'status': 'failed', 'newStartAttempted': started_new,
                       'manualRecoveryRequired': True, 'previousContainers': renamed}
            failure_path.write_text(json.dumps(failure))
            # 先落失败记录。清理一项失败也继续尝试停其他本次新容器。
            cleanup_ok = True
            for identifier in created.values():
                for command in [['docker', 'update', '--restart=no', identifier],
                                ['docker', 'stop', '--time', '30', identifier]]:
                    try:
                        result = subprocess.run(command, capture_output=True, timeout=45)
                        # 未启动容器stop可返回非0；下方inspect状态为准。
                        if command[1] == 'update' and result.returncode != 0:
                            cleanup_ok = False
                    except (OSError, subprocess.TimeoutExpired):
                        cleanup_ok = False
                try:
                    if inspect(identifier)['State']['Running']:
                        cleanup_ok = False
                except Exception:
                    cleanup_ok = False
            if not cleanup_ok:
                raise RuntimeError('Failed to confirm new containers stopped; manual recovery required')
            if not started_new:
                for identifier in created.values():
                    run(['docker', 'rm', identifier])  # 从未启动，无状态写入；不带-v。
                for role in renamed:
                    run(['docker', 'rename', old[role]['Id'], SERVICES[role][0]])
                for role in stopped:
                    data = old[role]
                    policy = data['HostConfig']['RestartPolicy']
                    restart = policy['Name'] or 'no'
                    if restart == 'on-failure' and policy.get('MaximumRetryCount'):
                        restart += ':' + str(policy['MaximumRetryCount'])
                    run(['docker', 'update', '--restart=' + restart, data['Id']])
                    if data['State']['Running']:
                        run(['docker', 'start', data['Id']])
                if any(not inspect(old[role]['Id'])['State']['Running'] for role in stopped if old[role]['State']['Running']):
                    raise RuntimeError('Old container state recovery failed; manual recovery required')
            failure['manualRecoveryRequired'] = started_new
            failure_path.write_text(json.dumps(failure))
            print('DEPLOY FAILED: new containers stopped; inspect controlled release directory. ' +
                  ('Data compatibility and backup recovery must be confirmed before restarting old services.' if started_new else 'Old service configuration restored.'))
            raise


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # 仅显示本脚本定义的安全错误，其他底层异常不回显正文。
        detail = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print('ERROR:', detail, '; no credentials or raw response printed')
        raise SystemExit(1)
