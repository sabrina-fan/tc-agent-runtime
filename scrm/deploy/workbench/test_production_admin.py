#!/usr/bin/env python3
"""生产实际配置的隔离 HTTP 回归；无需证书、生产密码或外网。"""
import base64
from contextlib import contextmanager
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
import uuid

sys.dont_write_bytecode = True
SOURCE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location(
    'production_admin_shared', SOURCE / 'test-admin' / 'test_prepare.py')
shared = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(shared)
docker, Probe = shared.docker, shared.Probe
MOUNT = '/etc/nginx/scrm-workbench'
ORIGIN = shared.ORIGIN
CREDENTIALS = shared.USER + ':' + shared.PASSWORD
FILES = ('public-scope.conf', 'studio-locations.conf', 'admin-auth.conf',
         'nginx.conf', 'platform-answer.conf', 'langfuse.nginx.conf', 'langfuse-proxy.conf')
HTML = ('<html><head><base href="/" /></head><body><script>'
        "window.MASTRA_STUDIO_BASE_PATH = '';"
        "window.MASTRA_API_PREFIX = '/api';"
        "window.MASTRA_AUTO_DETECT_URL = 'false';"
        '</script></body></html>')


def hashes():
    return {name: hashlib.sha256((SOURCE / name).read_bytes()).hexdigest()
            for name in FILES}


def backend(name, port):
    # 复用共享后端生成器，仅将 Unix listener 改为真实生产 TCP 端口。
    text = shared.backend(name, ['/tmp/production-' + str(port) + '.sock'])
    text = text.replace('listen unix:/tmp/production-' + str(port) + '.sock;',
                        'listen 127.0.0.1:' + str(port) + ';')
    text = text.replace('"method":"$request_method",',
                        '"method":"$request_method","uri":"$uri",'
                        '"host":"$http_host","proto":"$http_x_forwarded_proto",'
                        '"encoding":"$http_accept_encoding",')
    if name == 'manager':
        text = text.replace('location / {', 'location = /agents {\n'
                            '    default_type text/html;\n'
                            '    return 200 \'' + HTML.replace("'", "\\'") + '\';\n}\n'
                            'location / {')
    return text


def nginx_config():
    # 保留整个生产 server 和所有 location；仅替换 TLS 监听与本地静态目录。
    production = (SOURCE / 'nginx.conf').read_text(encoding='utf-8')
    production = production.replace('listen 443 ssl;', 'listen 127.0.0.1:18080;')
    production = re.sub(r'^\s*(?:listen \[::\]:443 ssl;|ssl_\w+ [^;]+;)\s*$',
                        '', production, flags=re.M)
    production = production.replace('root /var/www/scrm-workbench;',
                                    'root ' + MOUNT + '/public;')
    stubs = ''.join(backend(name, port) for name, port in (
        ('manager', 12124), ('trial', 12128), ('knowledge', 12129),
        ('platform', 12146), ('talk-match', 12121),
        ('langfuse', 12084), ('media', 12087)))
    return ('user root;\nworker_processes 1;\npid /tmp/nginx-production.pid;\n'
            'error_log /dev/stderr info;\nevents { worker_connections 128; }\n'
            'http {\naccess_log off;\nproxy_temp_path /tmp/proxy-temp;\n'
            'client_body_temp_path /tmp/client-temp;\n' + stubs + production + '\n}\n')


@contextmanager
def running_nginx(authenticated=True):
    name = 'scrm-production-admin-' + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix='scrm-production-admin-') as directory:
        target = Path(directory)
        for filename in FILES:
            if filename == 'nginx.conf':
                continue
            text = (SOURCE / filename).read_text(encoding='utf-8')
            if filename == 'public-scope.conf':
                text = text.replace('https://airesp.tongchongpet.cn', ORIGIN)
            if filename == 'studio-locations.conf' and not authenticated:
                text = text.replace('    include ' + MOUNT + '/admin-auth.conf;\n', '')
            (target / filename).write_text(text, encoding='utf-8', newline='\n')
        digest = base64.b64encode(hashlib.sha1(shared.PASSWORD.encode()).digest()).decode()
        (target / 'admin.htpasswd').write_text(shared.USER + ':{SHA}' + digest + '\n',
                                               encoding='ascii')
        (target / 'nginx.conf').write_text(nginx_config(), encoding='utf-8', newline='\n')
        (target / 'public' / 'skills').mkdir(parents=True)
        (target / 'public' / 'index.html').write_text('synthetic-home', encoding='ascii')
        (target / 'public' / 'skills' / 'index.html').write_text('synthetic-skills', encoding='ascii')
        try:
            docker('run', '--detach', '--name', name, '--pull=never', '--network', 'none',
                   '--mount', 'type=bind,source=' + str(target.resolve()) + ',target=' + MOUNT + ',readonly',
                   '--entrypoint', '/bin/sh', shared.IMAGE, '-c',
                   'exec nginx -c ' + MOUNT + '/nginx.conf -g "daemon off;"')
            probe = Probe(name)
            for attempt in range(20):
                try:
                    probe.request('/')
                    break
                except AssertionError:
                    state = docker('inspect', '--format', '{{.State.Running}}', name).stdout.strip()
                    if state != b'true' or attempt == 19:
                        logs = docker('logs', name, check=False)
                        raise AssertionError(logs.stderr.decode(errors='replace'))
            docker('exec', name, 'nginx', '-t', '-c', MOUNT + '/nginx.conf')
            yield probe
        finally:
            result = docker('rm', '--force', name, check=False)
            if result.returncode and b'No such container' not in result.stderr:
                raise AssertionError('清理隔离容器失败：' + result.stderr.decode(errors='replace'))


class ProductionAdminTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        docker('image', 'inspect', shared.IMAGE)
        cls.before = hashes()
        cls.context = running_nginx()
        cls.probe = cls.context.__enter__()
        cls.addClassCleanup(cls.context.__exit__, None, None, None)

    def assert_gate(self, probe, path, credentials=None):
        status, headers, body = probe.request(path, credentials=credentials)
        self.assertEqual(status, 401, (path, body))
        self.assertIn('WWW-Authenticate: Basic', headers)

    def assert_backend(self, path, name, method='GET', origin=None, probe=None):
        status, _, body = (probe or self.probe).request(path, method, CREDENTIALS, origin)
        self.assertEqual(status, 200, (path, method, body))
        payload = json.loads(body)
        self.assertEqual(payload['backend'], name)
        self.assertEqual(payload['method'], method)
        self.assertEqual(payload['uri'], path.removeprefix('/agent'))
        self.assertEqual(payload['authorization'], '')
        self.assertEqual(payload['cookie'], '')
        return payload

    def test_anonymous_and_wrong_password_all_three_gates(self):
        for path in ('/agent/api/agents', '/agent/internal/rag/v1/overview',
                     '/agent/api/knowledge', '/agent/api/knowledge/company-development/tree',
                     '/agent/agents'):
            for credentials in (None, shared.USER + ':wrong'):
                with self.subTest(path=path, credentials=credentials):
                    self.assert_gate(self.probe, path, credentials)

    def test_authenticated_management_get(self):
        for path in ('/agent/api/agents', '/agent/api/tools',
                     '/agent/api/tools/synthetic-tool', '/agent/api/new-management-feature',
                     '/agent/internal/rag/v1/overview'):
            with self.subTest(path=path):
                self.assert_backend(path, 'manager')

    def test_management_all_write_methods_reach_backend(self):
        # DELETE 的确认/幂等业务 guard 属于框架；这里只验证网关可达性。
        for method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            with self.subTest(method=method):
                payload = self.assert_backend('/agent/api/editor/edit', 'manager', method, ORIGIN)
                self.assertEqual(payload['origin'], 'http://127.0.0.1:12124')
                self.assertEqual(payload['host'], '127.0.0.1:12124')
                self.assertEqual(payload['proto'], 'http')

    def test_origin_mapping_same_foreign_and_absent(self):
        for origin, expected in ((ORIGIN, 'http://127.0.0.1:12124'),
                                 ('https://foreign.invalid', 'https://invalid-origin.invalid'),
                                 (None, '')):
            for path, method in (('/agent/api/editor/edit', 'POST'),
                                 ('/agent/internal/rag/v1/overview', 'GET')):
                with self.subTest(origin=origin, path=path):
                    self.assertEqual(self.assert_backend(path, 'manager', method, origin)['origin'],
                                     expected)

    def test_trial_memory_exact_allowlist(self):
        cases = [('GET', '/agent/api/memory/status'), ('HEAD', '/agent/api/memory/config'),
                 ('GET', '/agent/api/memory/config'), ('GET', '/agent/api/memory/threads'),
                 ('GET', '/agent/api/memory/threads/aa-bb'),
                 ('GET', '/agent/api/memory/threads/aa-bb/messages'),
                 ('GET', '/agent/api/memory/threads/aa-bb/working-memory')]
        cases += [(method, path) for method in ('POST', 'PATCH', 'PUT', 'DELETE')
                  for path in ('/agent/api/memory/threads', '/agent/api/memory/threads/aa-bb')]
        for method, path in cases:
            with self.subTest(method=method, path=path):
                if method == 'HEAD':
                    self.assertEqual(self.probe.request(path, method, CREDENTIALS, ORIGIN)[0], 200)
                    continue
                payload = self.assert_backend(path, 'trial', method, ORIGIN)
                self.assertEqual(payload['origin'], ORIGIN)
                self.assertEqual(payload['host'], 'test')

    def test_trial_chat_exact_allowlist(self):
        for agent in ('teacher-twin', 'teacher-assistant'):
            for operation in ('stream', 'stream/vnext', 'generate', 'generate/vnext',
                              'stream-until-idle', 'runs/aa-bb/abort', 'threads/subscribe'):
                with self.subTest(agent=agent, operation=operation):
                    path = '/agent/api/agents/' + agent + '/' + operation
                    self.assertEqual(self.assert_backend(path, 'trial', 'POST', ORIGIN)['origin'], ORIGIN)

    def test_trial_memory_near_misses_are_private(self):
        for method, path in (
            ('GET', '/agent/api/memory/threads/not-hex/messages'),
            ('GET', '/agent/api/memory/status/extra'),
            ('POST', '/agent/api/memory/threads/aa-bb/messages'),
            ('PATCH', '/agent/api/memory/threads/aa-bb/working-memory'),
            ('GET', '/agent/api/memory')):
            with self.subTest(method=method, path=path):
                self.assertEqual(self.probe.request(path, method, CREDENTIALS, ORIGIN)[0], 403)

    def test_trial_agent_near_misses_route_to_manager(self):
        for method, path in (
            ('POST', '/agent/api/agents/other-agent/stream'),
            ('POST', '/agent/api/agents/teacher-twin/stream/extra'),
            ('PUT', '/agent/api/agents/teacher-twin/stream'),
            ('GET', '/agent/api/agents/teacher-twin/stream')):
            with self.subTest(method=method, path=path):
                self.assert_backend(path, 'manager', method, ORIGIN)

    def test_native_knowledge_get_and_write_405(self):
        for path in ('/agent/api/knowledge', '/agent/api/knowledge/company-development/tree',
                     '/agent/api/knowledge/company-development/pages/synthetic-page'):
            with self.subTest(path=path):
                self.assert_backend(path, 'knowledge')
            for method in ('POST', 'PUT', 'PATCH', 'DELETE'):
                with self.subTest(path=path, method=method):
                    self.assertEqual(self.probe.request(path, method, CREDENTIALS, ORIGIN)[0], 405)

    def test_unknown_methods_private_403(self):
        for method in ('OPTIONS', 'PROPFIND', 'CUSTOM'):
            with self.subTest(method=method):
                self.assertEqual(self.probe.request('/agent/api/agents', method, CREDENTIALS)[0], 403)

    def test_trace_rejected_by_nginx_core(self):
        # TRACE 在 location rewrite/access 阶段之前由 Nginx 核心拒绝，不虚报为 private 403。
        self.assertEqual(self.probe.request('/agent/api/agents', 'TRACE', CREDENTIALS)[0], 405)

    def test_actual_studio_head_base_and_auto_detect(self):
        status, _, body = self.probe.request('/agent/agents', credentials=CREDENTIALS)
        self.assertEqual(status, 200)
        for expected in ('<base href="/agent/" />',
                         "window.MASTRA_STUDIO_BASE_PATH = '/agent';",
                         "window.MASTRA_API_PREFIX = '/agent/api';",
                         "window.MASTRA_AUTO_DETECT_URL = 'true';"):
            self.assertIn(expected, body)
        self.assertNotIn("MASTRA_AUTO_DETECT_URL = 'false'", body)
        status, _, body = self.probe.request('/agent/agents', 'HEAD', CREDENTIALS)
        self.assertEqual(status, 200)
        self.assertEqual(body, '')

    def test_real_non_agent_locations_without_added_auth(self):
        # 使用生产 nginx.conf 及其真实 include；合成后端不证明 LF 自身会话或模型业务。
        for path, expected in (('/', 'synthetic-home'), ('/skills/', 'synthetic-skills'),
                               ('/langfuse/', 'langfuse'),
                               ('/api/project/synthetic/visit', 'langfuse'),
                               ('/api/ai/v1/agents/teacher-twin/answer', 'platform'),
                               ('/api/ai/v1/agents/teacher-assistant/answer', 'platform')):
            for credentials in (None, shared.USER + ':wrong'):
                with self.subTest(path=path, credentials=credentials):
                    method = 'POST' if path.endswith('/answer') else 'GET'
                    status, headers, body = self.probe.request(path, method, credentials)
                    self.assertEqual(status, 200, body)
                    self.assertNotIn('WWW-Authenticate', headers)
                    self.assertIn(expected, body)

    def test_fault_injection_same_gate_assertion_detects_anonymous_200(self):
        with running_nginx(authenticated=False) as baseline:
            for path in ('/agent/api/agents', '/agent/internal/rag/v1/overview',
                         '/agent/api/knowledge'):
                with self.subTest(path=path):
                    self.assertEqual(baseline.request(path)[0], 200)
                    with self.assertRaises(AssertionError):
                        self.assert_gate(baseline, path)

    def test_production_sources_unchanged(self):
        self.assertEqual(self.before, hashes())


if __name__ == '__main__':
    before = hashes()
    result = unittest.main(verbosity=2, exit=False)
    if before != hashes():
        raise SystemExit('失败：生产配置发生变化')
    raise SystemExit(not result.result.wasSuccessful())
