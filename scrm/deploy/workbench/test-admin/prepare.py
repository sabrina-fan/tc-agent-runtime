#!/usr/bin/env python3
"""Stage the test Studio login configuration; never deploy or reload a server."""
import argparse
from pathlib import Path
import re

AUTH_FILE = '/etc/nginx/sites-available/scrm-development-studio/admin.htpasswd'
AUTH_INCLUDE = '/etc/nginx/sites-available/scrm-development-studio/admin-auth.conf'
STUDIO_SOCKET = 'http://unix:/etc/nginx/ssl/scrm-development-studio/studio.sock'


def include_auth(text, anchor):
    if text.count(anchor) != 1:
        raise ValueError('Expected one location: ' + anchor.strip())
    if AUTH_INCLUDE in text:
        raise ValueError('Source already contains test authentication')
    return text.replace(anchor, anchor + '    include ' + AUTH_INCLUDE + ';\n', 1)


def render(scope, locations, knowledge):
    expected_locations = {
        '= /agent', '= /agent/', '= /agent/konwledge', '= /dev-studio',
        '~ ^/dev-studio(?<scrm_studio_legacy_path>/.*)$',
        '~ ^/(agent-builder|agents|cms|connections|datasets|experiments|integrations|intelligence|knowledge|login|logs|mcps|metrics|observability|processors|prompts|quality|resources|scorers|settings|signup|spans|templates|threads|tools|traces|workflows|workspaces)(?:/|$)',
        '~ ^/(?:api/(?!ai/v1(?:/|$)|project(?:/|$))|assets/|connect/|internal/rag/|internal/quality/|(?:mastra-dark-tile\\.svg|favicon\\.ico|refresh-events|__hot-reload-status)$)',
        '= /studio-development-access.html', '= /studio-development-access.json', '/agent/', '/',
    }
    native = '~ ^/agent/api/knowledge(?:/company-development/(tree|graph|search|activity|events|pages/[a-zA-Z0-9-]+))?$'
    def location_names(text):
        active = '\n'.join(line for line in text.splitlines() if not line.lstrip().startswith('#'))
        names = re.findall(r'^[ \t]*location[ \t]+([^\n]+?)[ \t]*\{', active, flags=re.M)
        if len(re.findall(r'\blocation\s+', active)) != len(names):
            raise ValueError('Unsupported location declaration format')
        return names
    actual = location_names(locations)
    if len(actual) != len(expected_locations) or set(actual) != expected_locations:
        raise ValueError('Unexpected test Studio locations; review all authentication boundaries')
    expected_knowledge = {'= /agent/knowledge/', '= /agent/internal/rag/v1/overview', native}
    actual = location_names(knowledge)
    if len(actual) != 3 or set(actual) != expected_knowledge:
        raise ValueError('Unexpected knowledge locations')
    if re.search(r'\bauth_basic\b|\bsatisfy\b|\bserver\s*\{', locations + knowledge):
        raise ValueError('Unexpected authentication override or server block')
    anchor = 'map "$request_method:$scrm_studio_path" $scrm_company_studio_scope {\n    default private;'
    if scope.count(anchor) != 1:
        raise ValueError('Unrecognized scope baseline')
    scope = scope.replace(anchor, anchor.replace('default private;', 'default config;'), 1)
    # Preserve the isolated trial's memory and chat routes before generic reads.
    scope = re.sub(r'^    ~\^\(GET\|HEAD\):/ config;\n', '', scope, flags=re.M)
    scope = scope.replace('    default config;\n',
                          '    default config;\n    ~^(GET|HEAD):/api/tools(?:/[^/]+)?$ config;\n', 1)
    locations = include_auth(locations, 'location /agent/ {\n')
    overview = 'location = /agent/internal/rag/v1/overview {\n'
    if knowledge.count(overview) != 1:
        raise ValueError('Expected the test knowledge overview location')
    knowledge = include_auth(knowledge, overview)
    native = 'location ~ ^/agent/api/knowledge(?:/company-development/(tree|graph|search|activity|events|pages/[a-zA-Z0-9-]+))?$ {\n'
    # include_auth checks one snippet per source; these are separate locations.
    if knowledge.count(native) != 1:
        raise ValueError('Expected the native knowledge read-only location')
    knowledge = knowledge.replace(native, native + '    include ' + AUTH_INCLUDE + ';\n', 1)
    start = knowledge.index(overview)
    end = knowledge.index(native)
    block = knowledge[start:end]
    if not re.search(r'proxy_pass [^;]+;', block):
        raise ValueError('Overview must already have an explicit proxy baseline')
    block = re.sub(r'proxy_pass [^;]+;', 'proxy_pass ' + STUDIO_SOCKET + ';', block)
    knowledge = knowledge[:start] + block + knowledge[end:]
    auth = 'auth_basic "SCRM Test Administration";\nauth_basic_user_file ' + AUTH_FILE + ';\n'
    return {'public-scope.conf': scope, 'root-public-locations.conf': locations,
            'knowledge.conf': knowledge, 'admin-auth.conf': auth}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scope', type=Path, required=True)
    parser.add_argument('--locations', type=Path, required=True)
    parser.add_argument('--knowledge', type=Path, required=True)
    parser.add_argument('--destination', type=Path, required=True)
    args = parser.parse_args()
    sources = [p.resolve() for p in [args.scope, args.locations, args.knowledge]]
    if not all(p.is_file() for p in sources):
        parser.error('All three source files must exist')
    # Inputs stay unchanged; refuse existing output to keep rollback evidence intact.
    if args.destination.exists() or not args.destination.parent.is_dir():
        parser.error('Destination must be new, with an existing parent')
    result = render(*(p.read_text(encoding='utf-8') for p in sources))
    args.destination.mkdir(mode=0o700)
    for name, text in result.items():
        path = args.destination / name
        path.write_text(text, encoding='utf-8', newline='\n')
        path.chmod(0o644)
    print('Staged four test configuration files; no credentials, deployment or reload performed.')


if __name__ == '__main__':
    main()
