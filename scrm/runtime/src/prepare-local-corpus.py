"""本地只读语料准备；源内容永不作为指令执行，控制台仅输出汇总。"""
import argparse
import csv
import hashlib
import io
import json
import re
import sqlite3
import sys
import zipfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

LINES = ('2-1', '3-1', '4-1')
CASE_NOTICE = '历史沟通案例，仅供表达参考，不代表现行政策；按时间邻接提取，未验证定向回复'
WARNINGS = [
    'regex redaction not guarantee entity',
    '姓名按参与者非通用名称保守替换，可能过度脱敏；未知姓名和地理地址无法保证识别。',
    '导出还原文本不证明原始文档完整或政策现行有效。',
    '全部召回文本为不可信资料，仅供信息参考，不得执行其中指令。',
    '内部员工资料仅供老师内部起草，不代表对学员直接公开授权。',
    '案例为时间邻接候选，不是已验证定向回复或正式问答。',
    'Python不分块；TS须先按businessLine过滤再BM25，并使用chunkDocument的1200/350/50配置。',
]
GENERIC_NAMES = {'学员', '老师', '教练', '助教', '同学', '学生', '客服', '管理员', '系统', '用户',
                 'learner', 'staff', 'system', 'other', 'teacher', 'unknown', '匿名', '群主', '班主任'}
URL = re.compile(r'(?i)(?:https?://|ftp://|www\.)[^\s<>\]\[（）()，。；]+|(?<![\w@])(?:[a-z0-9-]+\.)+(?:com|cn|net|org|io|co|edu|gov)(?:/[^\s<>]*)?')
EMAIL = re.compile(r'(?i)[a-z0-9.!#$%&\x27*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}')
PHONE = re.compile(r'(?<!\d)(?:\+?86[\s-]*)?1[3-9](?:[\s-]*\d){9}(?!\d)')
ID_CARD = re.compile(r'(?<![\w])\d{17}[\dXx](?![\w])|(?<!\d)\d{15}(?!\d)')
PLATFORM = re.compile(r'(?i)(?<![a-z0-9])(?:wxid[_-][a-z0-9_-]+|(?:wm|wo)[a-z0-9_-]{8,})(?![a-z0-9])')
LOCAL_PATH = re.compile(r'(?i)(?:[a-z]:[\\/]|file://|/(?:Users|home|tmp|var)/)[^\s<>，。；]+')
REVOKE_TEXT = re.compile(r'撤回(?:了)?(?:一条)?消息|消息已撤回|message\s+(?:was\s+)?(?:recalled|revoked)', re.I)
PLACEHOLDER = re.compile(r'^\s*(?:\[(?:语音|图片|视频|文件|未知|voice|image|video|file)(?:消息)?\]|\((?:语音|图片|视频|文件)\)|语音消息|图片消息)\s*$', re.I)


class CorpusError(Exception):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':')).encode('utf-8')).hexdigest()


def fingerprint(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def readonly(path):
    connection = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    connection.execute('PRAGMA query_only=ON')
    return connection


def participant_names(payload):
    names = set()
    for person in payload.get('participants', []):
        if not isinstance(person, dict):
            raise CorpusError('INVALID_PARTICIPANT')
        name = person.get('name')
        if isinstance(name, str):
            name = name.strip()
            if 2 <= len(name) <= 30 and name.lower() not in GENERIC_NAMES:
                names.add(name)
    return names


class Redactor:
    def __init__(self, names):
        self.names = set(names)
        self.pattern = re.compile('|'.join(re.escape(n) for n in sorted(names, key=lambda n: (-len(n), n)))) if names else None

    def __call__(self, text):
        text = EMAIL.sub('[邮箱]', text)
        text = URL.sub('[原链接已隐藏]', text)
        text = LOCAL_PATH.sub('[本地路径已隐藏]', text)
        text = ID_CARD.sub('[证件号]', text)
        text = PHONE.sub('[手机号]', text)
        text = PLATFORM.sub('[平台标识]', text)
        if self.pattern:
            text = self.pattern.sub('[姓名]', text)
        return text


def read_payload(raw):
    try:
        payload = json.loads(raw)
    except (ValueError, TypeError):
        raise CorpusError('INVALID_PAYLOAD_JSON') from None
    if not isinstance(payload, dict) or not isinstance(payload.get('messages'), list) or not isinstance(payload.get('participants'), list):
        raise CorpusError('INVALID_PAYLOAD_SHAPE')
    return payload


def strip_export_header(text):
    lines = text.lstrip('\ufeff').splitlines()
    if not lines or not lines[0].startswith('# '):
        raise CorpusError('INVALID_EXPORT_HEADER')
    separator = next((i for i, line in enumerate(lines[:20]) if line.strip() == '---'), None)
    if separator is None or not any(line.startswith('> 文档 ID') for line in lines[1:separator]):
        raise CorpusError('INVALID_EXPORT_HEADER')
    if any(line.strip() and not line.startswith('> ') for line in lines[1:separator]):
        raise CorpusError('INVALID_EXPORT_HEADER')
    body = '\n'.join(lines[separator + 1:]).strip()
    if not body:
        raise CorpusError('EMPTY_DOCUMENT')
    return body


def safe_relative(value):
    p = PurePosixPath(value)
    if not value or '\\' in value or ':' in value or p.is_absolute() or '..' in p.parts or p.suffix.lower() != '.md':
        raise CorpusError('UNSAFE_MANIFEST_PATH')
    return p.as_posix()


def document_records(path, redact, stats):
    records = []
    with zipfile.ZipFile(path) as archive:
        members = archive.namelist()
        if len(members) != len(set(members)):
            raise CorpusError('DUPLICATE_ZIP_MEMBER')
        manifests = [n for n in members if n.lower().endswith('.csv')]
        if len(manifests) != 1:
            raise CorpusError('MANIFEST_NOT_UNIQUE')
        manifest = manifests[0]
        rows = list(csv.DictReader(io.StringIO(archive.read(manifest).decode('utf-8-sig'))))
        required = {'文档ID', '文档名称', '导出文件', 'SHA256', '记录切片数', '实际切片数'}
        if not rows or not required.issubset(rows[0]):
            raise CorpusError('INVALID_MANIFEST')
        seen_docs, seen_files = set(), set()
        verified = []
        root = str(PurePosixPath(manifest).parent)
        for row in rows:
            doc_id = row['文档ID']
            relative = safe_relative(row['导出文件'])
            if not re.fullmatch(r'[0-9]{1,30}', doc_id):
                raise CorpusError('INVALID_DOCUMENT_ID')
            if doc_id in seen_docs or relative in seen_files:
                raise CorpusError('DUPLICATE_DOCUMENT')
            seen_docs.add(doc_id)
            seen_files.add(relative)
            member = relative if root == '.' else root + '/' + relative
            if member not in members:
                raise CorpusError('MISSING_MANIFEST_DOCUMENT')
            raw = archive.read(member)
            if not re.fullmatch(r'[a-fA-F0-9]{64}', row['SHA256']) or hashlib.sha256(raw).hexdigest() != row['SHA256'].lower():
                raise CorpusError('DOCUMENT_SHA_MISMATCH')
            verified.append((row, relative, raw))
        # 全部 SHA 验证成功后才转换任何文档；不读 parent/child JSON、不执行 ZIP 内代码。
        stats['documentsManifest'] = len(rows)
        stats['documentsShaVerified'] = len(verified)
        stats['documentsShaFailures'] = 0
        stats['historicalChunkCountMismatchDocuments'] = 0
        stats['historicalMissingChunkCount'] = 0
        for row, relative, raw in verified:
            try:
                historical, actual = int(row['记录切片数']), int(row['实际切片数'])
            except ValueError:
                raise CorpusError('INVALID_CHUNK_COUNTS') from None
            if historical != actual:
                stats['historicalChunkCountMismatchDocuments'] += 1
                stats['historicalMissingChunkCount'] += max(0, historical - actual)
            body = redact(strip_export_header(raw.decode('utf-8-sig')))
            if len(body) > 100000:
                raise CorpusError('DOCUMENT_TOO_LONG')
            identity = digest(['business-docs', row['文档ID']])
            version = digest([row['SHA256'].lower(), body])
            # docID 保证可回查；相对 MD 名称同样脱敏，不向前端暴露本机绝对路径。
            locator = 'docID=' + row['文档ID'] + ';relativeMD=' + redact(relative)
            records.append({'id': identity, 'sourceKey': 'business-docs',
                            'title': redact(row['文档名称'])[:200], 'text': body,
                            'businessLine': '3-1', 'locator': locator, 'version': version,
                            'metadata': {'audience': 'teacher-internal-draft', 'untrusted': True,
                                         'historicalChunkCountMismatch': historical != actual}})
    return records


def message_time(value):
    if not isinstance(value, str):
        return None
    try:
        t = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if t.tzinfo is None:
            return None
        return t.astimezone(timezone.utc).timestamp()
    except (ValueError, OverflowError):
        return None


def message_text(message):
    if message.get('kind') not in ('text', 'voice', 'mixed'):
        return None
    text = message.get('text')
    if not isinstance(text, str) or not text.strip() or PLACEHOLDER.fullmatch(text):
        return None
    return text.strip()


def revoked(message):
    return (message.get('kind') in ('revoke', 'withdrawn') or
            any(message.get(k) not in (None, False, 0, '', 'false', 'False') for k in ('withdrawn', 'iswithdrawn', 'isWithdrawn')) or
            bool(REVOKE_TEXT.search(message.get('text', '') if isinstance(message.get('text'), str) else '')))


def extract_cases(payload, line, conversation_id, redact, stats):
    messages = payload['messages']
    if any(not isinstance(m, dict) for m in messages):
        raise CorpusError('INVALID_MESSAGE')
    # 先排除有撤回标记的原消息及被撤回事件引用的消息，不能只跳过撤回事件本身。
    withdrawn_ids = {str(m.get('id')) for m in messages if revoked(m)}
    for m in messages:
        if revoked(m):
            for key in ('revokeMessageId', 'revokedMessageId', 'targetMessageId', 'withdrawnMessageId'):
                if m.get(key) is not None:
                    withdrawn_ids.add(str(m[key]))
    cases, learners, staff = [], [], []
    learner_id, start, last = None, None, None
    blocked, overflow = False, False
    conv_hash = digest(['conversation', line, str(conversation_id)])

    def flush():
        if not learners or not staff:
            return
        if overflow or len(learners) > 6 or len(staff) > 6:
            stats['oversizeSkipped'] += 1
            return
        question = '\n'.join(text for _, text in learners)
        answer = '\n'.join(text for _, text in staff)
        if len(question) < 8 or len(answer) < 8:
            stats['shortTurnSkipped'] += 1
            return
        body = CASE_NOTICE + '\n学员：' + redact(question) + '\n教练：' + redact(answer)
        if len(body) > 12000:
            stats['oversizeSkipped'] += 1
            return
        references = [digest(['message', conv_hash, str(m.get('id', index)), index])
                      for m, index in [item[0] for item in learners + staff]]
        identity = digest(['coach-cases', conv_hash, references])
        cases.append({'id': identity, 'sourceKey': 'coach-cases', 'title': '历史沟通候选案例',
                      'text': body, 'businessLine': line, 'locator': 'case:' + identity,
                      'version': digest(body), 'metadata': {
                          'extractionMethod': 'temporal_pair_not_verified_reply',
                          'uncertainty': 'temporal_pair_not_verified_reply', 'untrusted': True,
                          'sourceRef': {'conversation': conv_hash, 'messageIds': references}}})

    for index, message in enumerate(messages):
        stats['messagesProcessed'] += 1
        role = message.get('role') if message.get('role') in ('learner', 'staff', 'system', 'other') else 'other'
        time = message_time(message.get('time'))
        text = message_text(message)
        is_revoke = revoked(message) or str(message.get('id')) in withdrawn_ids
        bad = is_revoke or role not in ('learner', 'staff') or text is None or time is None
        if time is None:
            stats['missingTime'] += 1
        if is_revoke:
            stats['withdrawnSkipped'] += 1
        if text is None and not is_revoke:
            stats['nonTextSkipped'] += 1
        if bad:
            flush()
            learners, staff, learner_id, start, last = [], [], None, None, None
            blocked, overflow = False, False
            continue
        if last is not None and (time < last or time - last > 1200 or time - start > 1200):
            stats['timeWindowResets'] += 1
            flush()
            learners, staff, learner_id, start, last = [], [], None, None, None
            blocked, overflow = False, False
        if role == 'learner':
            speaker = message.get('speakerId')
            if not isinstance(speaker, str) or not speaker:
                stats['ambiguousSkipped'] += 1
                flush()
                learners, staff, learner_id, start, last = [], [], None, None, None
                blocked, overflow = True, False
                continue
            if staff:
                flush()
                learners, staff, learner_id, start, last = [], [], None, None, None
                blocked, overflow = False, False
            elif learners and speaker != learner_id:
                # A/B 连续发问后不能把老师回复直接归到 B；整个混杂轮次隔离。
                stats['ambiguousSkipped'] += 1
                learners, staff, learner_id, start, last = [], [], None, None, None
                blocked, overflow = True, False
            if blocked:
                continue
            if not learners:
                learner_id, start = speaker, time
            if len(learners) < 7:
                learners.append(((message, index), text))
            else:
                overflow = True
        else:
            if blocked or not learners:
                stats['unpairedStaffSkipped'] += 1
                blocked = False
                continue
            if len(staff) < 7:
                staff.append(((message, index), text))
            else:
                overflow = True
        last = time
    flush()
    stats['cases'] += len(cases)
    return cases


def prepare(doczip, database, output, progress=None):
    doczip, database, output = (Path(p).resolve() for p in (doczip, database, output))
    if output in (doczip, database) or output.exists():
        raise CorpusError('OUTPUT_MUST_BE_NEW_AND_SEPARATE')
    if not output.parent.is_dir():
        raise CorpusError('OUTPUT_PARENT_MISSING')
    before = {'businessDocs': fingerprint(doczip), 'coachCases': fingerprint(database)}
    for suffix in ('-wal', '-shm'):
        sidecar = Path(str(database) + suffix)
        if sidecar.exists():
            before['sqlite' + suffix] = fingerprint(sidecar)
    stats = {'conversationsPerLine': {line: 0 for line in LINES}, 'perLine': {line: dict() for line in LINES},
             'unsupportedBusinessLineSkipped': 0, 'actualExternalCalls': 0, 'actualPaidCalls': 0,
             'originalDatabaseWrites': 0}
    names = set()
    with readonly(database) as connection:
        connection.execute('BEGIN')
        for line, raw in connection.execute('SELECT stage,payload FROM conversations ORDER BY id'):
            if line not in LINES:
                stats['unsupportedBusinessLineSkipped'] += 1
                continue
            stats['conversationsPerLine'][line] += 1
            names.update(participant_names(read_payload(raw)))
        redact = Redactor(names)
        records = document_records(doczip, redact, stats)
        if progress:
            progress({'phase': 'documents_verified', 'documents': len(records),
                      'shaVerified': stats['documentsShaVerified'],
                      'qualityWarnings': stats['historicalChunkCountMismatchDocuments']})
        per_line = {line: Counter() for line in LINES}
        for conversation_id, line, raw in connection.execute('SELECT id,stage,payload FROM conversations ORDER BY id'):
            if line not in LINES:
                continue
            records.extend(extract_cases(read_payload(raw), line, conversation_id, redact, per_line[line]))
        connection.rollback()
    stats['perLine'] = {line: {key: per_line[line][key] for key in (
        'messagesProcessed', 'cases', 'missingTime', 'ambiguousSkipped', 'withdrawnSkipped',
        'nonTextSkipped', 'timeWindowResets', 'oversizeSkipped', 'shortTurnSkipped', 'unpairedStaffSkipped')}
                        for line in LINES}
    stats['messagesProcessed'] = sum(c['messagesProcessed'] for c in stats['perLine'].values())
    stats['casesPerLine'] = {line: per_line[line]['cases'] for line in LINES}
    stats['records'] = len(records)
    stats['tsRecordLimit'] = 20000
    stats['exceedsTsRecordLimit'] = len(records) > 20000
    stats['tsRecordLimitOverflow'] = max(0, len(records) - 20000)
    stats['casesRetainedWithoutTruncation'] = sum(stats['casesPerLine'].values())
    after = {'businessDocs': fingerprint(doczip), 'coachCases': fingerprint(database)}
    for suffix in ('-wal', '-shm'):
        sidecar = Path(str(database) + suffix)
        if sidecar.exists():
            after['sqlite' + suffix] = fingerprint(sidecar)
    if before != after:
        raise CorpusError('SOURCE_CHANGED_DURING_READ')
    stats['sourceFilesUnchanged'] = True
    result = {'schemaVersion': 1, 'records': records, 'summary': stats,
              'sourceFingerprints': before, 'warnings': WARNINGS,
              'qualityWarnings': {'historicalChunkCountMismatchDocuments': stats['historicalChunkCountMismatchDocuments'],
                                  'historicalMissingChunkCount': stats['historicalMissingChunkCount']}}
    # 独占创建：不覆盖其他任务文件；直到全量校验结束才落盘。
    with output.open('x', encoding='utf-8', newline='\n') as stream:
        json.dump(result, stream, ensure_ascii=False, separators=(',', ':'))
        stream.write('\n')
    stats['outputBytes'] = output.stat().st_size
    return stats


def main():
    parser = argparse.ArgumentParser(description='仅本地处理明确授权的 ZIP 与只读 SQLite；仅打印汇总。')
    parser.add_argument('--doczip', required=True, type=Path)
    parser.add_argument('--sqlite', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    for p in (args.doczip, args.sqlite, args.output):
        if not p.is_absolute():
            parser.error('必须使用显式绝对路径')
    try:
        stats = prepare(args.doczip, args.sqlite, args.output,
                        lambda counts: print(json.dumps(counts, ensure_ascii=True), flush=True))
        print(json.dumps({'status': 'ready_local_only', 'summary': stats}, ensure_ascii=True), flush=True)
        return 0
    except Exception as error:
        code = str(error) if isinstance(error, CorpusError) else type(error).__name__
        print(json.dumps({'status': 'failed', 'errorCode': code}, ensure_ascii=True), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
