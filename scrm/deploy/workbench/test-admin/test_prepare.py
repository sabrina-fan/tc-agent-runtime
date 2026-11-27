#!/usr/bin/env python3
"""仅使用合成凭据和本地隔离 Nginx 的 prepare 回归测试。"""
import base64
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
import unittest
import uuid

HERE = Path(__file__).resolve().parent
SOURCE = HERE.parent
SPEC = importlib.util.spec_from_file_location('test_admin_prepare', HERE / 'prepare.py')
prepare = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(prepare)
IMAGE = 'nginx:1.31.9-alpine'
MOUNT = '/etc/nginx/sites-available/scrm-development-studio'
USER = 'synthetic-admin'
PASSWORD = 'local-test-only-password'
ORIGIN = 'https://test.invalid'
DOCKER = (os.environ.get('DOCKER_CLI') or shutil.which('docker') or
          'C:/Users/EDY/AppData/Local/Programs/DockerDesktop/resources/bin/docker.exe')
TEMPLATES = tuple(SOURCE / name for name in (
    'public-scope.conf', 'studio-locations.conf', 'nginx.conf', 'nginx-http.conf'))


def hashes():
    return {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in TEMPLATES}


def inputs(locations=None):
    scope = (SOURCE / 'public-scope.conf').read_text(encoding='utf-8')
    # 模拟测试站点同源地址，不连接或请求任何真实站点。
    scope = scope.replace('https://airesp.tongchongpet.cn', ORIGIN)
    if locations is None:
        locations = (SOURCE / 'studio-locations.conf').read_text(encoding='utf-8')
    # 仅替换生产认证文件；其他认证指令仍交给 renderer 拒绝。
    locations = re.sub(r'^[ \t]*include /etc/nginx/scrm-workbench/admin-auth\.conf;[ \t]*\n',
                       '', locations, flags=re.M)
    overview_pattern = (r'^location = /agent/internal/rag/v1/overview \{'
                        r'(?:[^\n]*\}|[\s\S]*?^\})[ \t]*\n')
    overview_match = re.search(overview_pattern, locations, flags=re.M)
    overview = '''location = /agent/internal/rag/v1/overview {
    proxy_pass http://unix:/tmp/old-overview.sock;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
}
'''
    if overview_match:
        original = overview_match.group()
        if 'proxy_pass ' in original:
            overview = re.sub(r'proxy_pass [^;]+;',
                              'proxy_pass http://unix:/tmp/old-overview.sock;', original)
        locations = locations[:overview_match.start()] + locations[overview_match.end():]
    start = locations.index('location ~ ^/agent/api/knowledge')
    end = locations.index('location /agent/ {', start)
    native = locations[start:end]
    native = native.replace('http://127.0.0.1:12129', 'http://unix:/tmp/knowledge.sock')
    knowledge = overview + native
    locations = locations[:start] + locations[end:]
    redirect = 'location = /agent/knowledge/ { return 307 /agent/knowledge$is_args$args; }\n'
    if locations.count(redirect) != 1:
        raise AssertionError('Expected the template knowledge redirect')
    locations = locations.replace(redirect, '', 1)
    knowledge = redirect + knowledge
    return scope, locations, knowledge


def docker(*args, check=True, data=None):
    result = subprocess.run([DOCKER, *args], input=data, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=35)
    if check and result.returncode:
        raise AssertionError('Docker 命令失败: ' + ' '.join(args) + '\n' +
                             result.stderr.decode('utf-8', errors='replace'))
    return result


def backend(name, sockets):
    listens = ''.join('listen unix:' + socket + ';\n' for socket in sockets)
    return '''server {
''' + listens + '''default_type application/json;
location / {
    return 200 '{"backend":"''' + name + '''","method":"$request_method","origin":"$http_origin","authorization":"$http_authorization","cookie":"$http_cookie"}';
}
}
'''


def nginx_config():
    return '''user root;
worker_processes 1;
pid /tmp/nginx-test.pid;
error_log /dev/stderr info;
events { worker_connections 128; }
http {
    access_log off;
    proxy_temp_path /tmp/proxy-temp;
    client_body_temp_path /tmp/client-temp;
    include ''' + MOUNT + '''/public-scope.conf;
    upstream scrm_workbench_management { server unix:/tmp/studio.sock; }
    upstream scrm_workbench_studio { server unix:/tmp/trial.sock; }
''' + backend('manager', ['/tmp/studio.sock', '/etc/nginx/ssl/scrm-development-studio/studio.sock']) + backend('trial', ['/tmp/trial.sock']) + backend('knowledge', ['/tmp/knowledge.sock']) + '''
    server {
        listen 127.0.0.1:18080;
        server_name test;
        include ''' + MOUNT + '''/root-public-locations.conf;
        include ''' + MOUNT + '''/knowledge.conf;
        location = /sidebar { return 200 'synthetic-sidebar'; }
        location /langfuse/ { return 200 'synthetic-langfuse'; }
        location /api/project/ { return 200 'synthetic-project'; }
    }
}
'''


class Probe:
    def __init__(self, name):
        self.name = name

    def request(self, path, method='GET', credentials=None, origin=None):
        headers = ['Host: test', 'Connection: close', 'Cookie: synthetic-cookie=only']
        if credentials is not None:
            token = base64.b64encode(credentials.encode()).decode()
            headers.append('Authorization: Basic ' + token)
        if origin:
            headers.append('Origin: ' + origin)
        headers.append('Content-Length: 0')
        raw = (method + ' ' + path + ' HTTP/1.1\r\n' + '\r\n'.join(headers) +
               '\r\n\r\n').encode()
        # BusyBox nc 在 stdin EOF 时可能提前结束；保持输入打开直到服务器关闭连接。
        with subprocess.Popen([DOCKER, 'exec', '-i', self.name, 'nc', '-w', '2',
                               '127.0.0.1', '18080'], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            process.stdin.write(raw)
            process.stdin.flush()
            response = process.stdout.read()
            process.stdin.close()
            errors = process.stderr.read()
            if process.wait(timeout=10):
                raise AssertionError('HTTP 探测失败: ' + errors.decode(errors='replace'))
        head, separator, body = response.partition(b'\r\n\r\n')
        if not separator:
            raise AssertionError('未收到完整 HTTP 响应: ' + repr(response))
        status = int(head.split(b' ', 2)[1])
        return status, head.decode(), body.decode()


@contextmanager
def running_nginx(authenticated=True):
    name = 'scrm-prepare-test-' + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix='scrm-prepare-test-') as directory:
        target = Path(directory)
        rendered = prepare.render(*inputs())
        if not authenticated:
            rendered = {key: value.replace('    include ' + prepare.AUTH_INCLUDE + ';\n', '')
                        for key, value in rendered.items()}
        for key, value in rendered.items():
            (target / key).write_text(value, encoding='utf-8', newline='\n')
        digest = base64.b64encode(hashlib.sha1(PASSWORD.encode()).digest()).decode()
        (target / 'admin.htpasswd').write_text(USER + ':{SHA}' + digest + '\n', encoding='ascii')
        (target / 'nginx.conf').write_text(nginx_config(), encoding='utf-8', newline='\n')
        try:
            docker('run', '--detach', '--name', name, '--pull=never', '--network', 'none',
                   '--mount', 'type=bind,source=' + str(target.resolve()) + ',target=' + MOUNT + ',readonly',
                   '--entrypoint', '/bin/sh', IMAGE, '-c',
                   'mkdir -p /etc/nginx/ssl/scrm-development-studio && '
                   'exec nginx -c ' + MOUNT + '/nginx.conf -g "daemon off;"')
            probe = Probe(name)
            for attempt in range(20):
                try:
                    probe.request('/sidebar')
                    break
                except AssertionError:
                    state = docker('inspect', '--format', '{{.State.Running}}', name).stdout.strip()
                    if state != b'true' or attempt == 19:
                        logs = docker('logs', name, check=False)
                        raise AssertionError(logs.stderr.decode(errors='replace'))
            docker('exec', name, 'nginx', '-t', '-c', MOUNT + '/nginx.conf')
            yield probe
        finally:
            # 只删除本测试随机命名的容器，失败时也执行。
            removal = docker('rm', '--force', name, check=False)
            if removal.returncode and b'No such container' not in removal.stderr:
                raise AssertionError('清理测试容器失败: ' + removal.stderr.decode(errors='replace'))


class RenderTests(unittest.TestCase):
    def test_four_outputs_and_fixed_auth_paths(self):
        result = prepare.render(*inputs())
        self.assertEqual(set(result), {'public-scope.conf', 'root-public-locations.conf',
                                       'knowledge.conf', 'admin-auth.conf'})
        self.assertIn('auth_basic_user_file ' + MOUNT + '/admin.htpasswd;', result['admin-auth.conf'])
        self.assertEqual(prepare.AUTH_INCLUDE, MOUNT + '/admin-auth.conf')

    def test_overview_uses_original_studio_socket(self):
        result = prepare.render(*inputs())['knowledge.conf']
        self.assertIn('proxy_pass ' + prepare.STUDIO_SOCKET + ';', result)
        self.assertNotIn('/tmp/old-overview.sock', result)

    def test_old_broad_get_rule_is_removed(self):
        scope, locations, knowledge = inputs()
        scope = scope.replace('    default private;\n',
                              '    default private;\n    ~^(GET|HEAD):/ config;\n')
        rendered = prepare.render(scope, locations, knowledge)
        self.assertNotIn('~^(GET|HEAD):/ config;', rendered['public-scope.conf'])

    def test_malformed_inputs_fail_closed(self):
        scope, locations, knowledge = inputs()
        cases = [('', locations, knowledge),
                 (scope.replace('default private;', 'default config;'), locations, knowledge),
                 (scope + scope, locations, knowledge),
                 (scope, locations.replace('location /agent/ {', 'location /missing/ {'), knowledge),
                 (scope, locations + '\nlocation /agent/ {\n}\n', knowledge),
                 (scope, locations + '\n    location = /agent/api/hidden { proxy_pass http://hidden; }\n', knowledge),
                 (scope, locations + '\nlocation = /agent/api/x {} location = /agent/api/y {}\n', knowledge),
                 (scope, locations, ''),
                 (scope, locations, knowledge.replace('proxy_pass http://unix:/tmp/old-overview.sock;', '')),
                 (scope, locations, knowledge.replace('location ~ ^/agent/api/knowledge', 'location ~ ^/missing'))]
        for number, case in enumerate(cases):
            with self.subTest(case=number), self.assertRaises(ValueError):
                prepare.render(*case)

    def test_production_overview_and_auth_include_variants(self):
        source = (SOURCE / 'studio-locations.conf').read_text(encoding='utf-8')
        source = re.sub(r'^location = /agent/internal/rag/v1/overview \{'
                        r'(?:[^\n]*\}|[\s\S]*?^\})[ \t]*\n', '', source, flags=re.M)
        production_include = '    include /etc/nginx/scrm-workbench/admin-auth.conf;\n'
        source = source.replace(production_include, '')
        overview_variants = {
            'generic-management': '',
            'legacy-404': 'location = /agent/internal/rag/v1/overview { return 404; }\n',
            'explicit-management': '''location = /agent/internal/rag/v1/overview {
    proxy_pass http://127.0.0.1:12124;
    proxy_set_header Authorization "";
    proxy_set_header Cookie "";
}
''',
        }
        overview_variants['named-management'] = overview_variants['explicit-management'].replace(
            'http://127.0.0.1:12124', 'http://scrm_workbench_management')
        for name, overview in overview_variants.items():
            for authenticated in (False, True):
                with self.subTest(overview=name, production_auth=authenticated):
                    locations = source.replace('location ~ ^/agent/api/knowledge',
                                               overview + 'location ~ ^/agent/api/knowledge', 1)
                    if authenticated:
                        locations = re.sub(
                            r'^(location (?:= /agent/internal/rag/v1/overview|'
                            r'~ \^/agent/api/knowledge[^\n]*|/agent/) \{)\n',
                            lambda match: match.group() + production_include,
                            locations, flags=re.M)
                    scope, root, knowledge = inputs(locations)
                    self.assertIn('proxy_pass http://unix:/tmp/old-overview.sock;', knowledge)
                    self.assertIn('proxy_pass http://unix:/tmp/knowledge.sock;', knowledge)
                    rendered = prepare.render(scope, root, knowledge)
                    combined = rendered['root-public-locations.conf'] + rendered['knowledge.conf']
                    self.assertNotIn('/etc/nginx/scrm-workbench/admin-auth.conf', combined)
                    self.assertEqual(combined.count('include ' + prepare.AUTH_INCLUDE + ';'), 3)
                    self.assertIn('proxy_pass ' + prepare.STUDIO_SOCKET + ';',
                                  rendered['knowledge.conf'])
                    self.assertNotIn('http://127.0.0.1:12124;', rendered['knowledge.conf'])

    def test_fixture_preserves_other_authentication_boundaries(self):
        source = (SOURCE / 'studio-locations.conf').read_text(encoding='utf-8')
        other_include = '    include /etc/nginx/other/admin-auth.conf;\n'
        scope, locations, knowledge = inputs(source.replace(
            'location /agent/ {\n', 'location /agent/ {\n' + other_include, 1))
        self.assertIn(other_include, locations)
        for directive in ('auth_basic "unexpected";', 'satisfy any;',
                          'include ' + prepare.AUTH_INCLUDE + ';'):
            with self.subTest(directive=directive):
                adapted = inputs(source.replace('location /agent/ {\n',
                                                'location /agent/ {\n    ' + directive + '\n', 1))
                self.assertIn(directive, adapted[1])
                with self.assertRaises(ValueError):
                    prepare.render(*adapted)

    def test_already_authenticated_input_rejected(self):
        result = prepare.render(*inputs())
        with self.assertRaises(ValueError):
            prepare.render(inputs()[0], result['root-public-locations.conf'], inputs()[2])

    def test_sources_unchanged_by_render(self):
        before = hashes()
        prepare.render(*inputs())
        self.assertEqual(before, hashes())


class NginxTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # 缺失 Docker 或镜像属于失败，不能跳过并宣称验收通过。
        docker('image', 'inspect', IMAGE)
        cls.before = hashes()
        cls.context = running_nginx()
        cls.probe = cls.context.__enter__()
        cls.addClassCleanup(cls.context.__exit__, None, None, None)

    def assert_backend(self, path, backend_name, method='GET', origin=None):
        status, _, body = self.probe.request(path, method, USER + ':' + PASSWORD, origin)
        self.assertEqual(status, 200, body)
        payload = json.loads(body)
        self.assertEqual(payload['backend'], backend_name)
        self.assertEqual(payload['method'], method)
        self.assertEqual(payload['authorization'], '')
        self.assertEqual(payload['cookie'], '')
        return payload

    def test_anonymous_pages_and_apis_require_auth(self):
        for path in ['/agent/agents', '/agent/api/agents', '/agent/api/tools',
                     '/agent/internal/rag/v1/overview', '/agent/api/knowledge',
                     '/agent/api/knowledge/company-development/tree']:
            with self.subTest(path=path):
                status, headers, _ = self.probe.request(path)
                self.assertEqual(status, 401)
                self.assertIn('WWW-Authenticate: Basic', headers)

    def test_wrong_password_rejected(self):
        for path in ['/agent/agents', '/agent/internal/rag/v1/overview', '/agent/api/knowledge']:
            with self.subTest(path=path):
                self.assertEqual(self.probe.request(path, credentials=USER + ':wrong')[0], 401)

    def test_correct_credentials_pages_and_apis(self):
        for path in ['/agent/agents', '/agent/api/agents', '/agent/api/new-management-feature']:
            with self.subTest(path=path):
                self.assert_backend(path, 'manager')

    def test_same_origin_management_writes(self):
        for method in ['POST', 'PUT', 'DELETE', 'PATCH']:
            with self.subTest(method=method):
                payload = self.assert_backend('/agent/api/editor/edit', 'manager', method, ORIGIN)
                self.assertEqual(payload['origin'], 'http://127.0.0.1:12124')

    def test_tools_reads_use_manager(self):
        for path in ['/agent/api/tools', '/agent/api/tools/synthetic-tool']:
            with self.subTest(path=path):
                self.assert_backend(path, 'manager')

    def test_memory_and_chat_remain_trial_isolated(self):
        for method, path in [('GET', '/agent/api/memory/status'),
                             ('GET', '/agent/api/memory/config'),
                             ('GET', '/agent/api/memory/threads'),
                             ('GET', '/agent/api/memory/threads/aa-bb/messages'),
                             ('POST', '/agent/api/memory/threads'),
                             ('PUT', '/agent/api/memory/threads/aa-bb'),
                             ('DELETE', '/agent/api/memory/threads/aa-bb'),
                             ('POST', '/agent/api/agents/teacher-twin/stream'),
                             ('POST', '/agent/api/agents/teacher-assistant/generate/vnext')]:
            with self.subTest(method=method, path=path):
                payload = self.assert_backend(path, 'trial', method, ORIGIN)
                self.assertEqual(payload['origin'], ORIGIN)

    def test_overview_and_native_knowledge(self):
        self.assert_backend('/agent/internal/rag/v1/overview', 'manager')
        for path in ['/agent/api/knowledge', '/agent/api/knowledge/company-development/tree',
                     '/agent/api/knowledge/company-development/pages/synthetic-page']:
            with self.subTest(path=path):
                self.assert_backend(path, 'knowledge')

    def test_non_agent_routes_have_no_added_basic_auth(self):
        for path in ['/sidebar', '/langfuse/', '/api/project/synthetic']:
            with self.subTest(path=path):
                status, headers, _ = self.probe.request(path)
                self.assertEqual(status, 200)
                self.assertNotIn('WWW-Authenticate', headers)

    def test_unprotected_baseline_is_detected(self):
        with running_nginx(authenticated=False) as baseline:
            for path in ['/agent/agents', '/agent/internal/rag/v1/overview', '/agent/api/knowledge']:
                with self.subTest(path=path):
                    status, _, _ = baseline.request(path)
                    self.assertEqual(status, 200)
                    # 同一个 401 断言在真实未保护基线中必须失败。
                    with self.assertRaises(AssertionError):
                        self.assertEqual(status, 401)

    def test_production_templates_unchanged(self):
        self.assertEqual(self.before, hashes())


if __name__ == '__main__':
    original = hashes()
    result = unittest.main(verbosity=2, exit=False)
    if original != hashes():
        raise SystemExit('失败：生产模板发生变化')
    raise SystemExit(not result.result.wasSuccessful())
