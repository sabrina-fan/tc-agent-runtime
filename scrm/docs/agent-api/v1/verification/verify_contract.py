#!/usr/bin/env python3
"""核对设计OpenAPI、构造样例及可确定的引用/数量约束；不调用业务、模型或发送。"""
import copy
import importlib.metadata
import json
from pathlib import Path
import re
from zoneinfo import ZoneInfo
from datetime import datetime

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate

ROOT = Path(__file__).resolve().parent.parent
SPEC = json.loads((ROOT / 'openapi.json').read_text())

def load(name):
    return json.loads((ROOT / 'examples' / (name + '.json')).read_text())

def check(schema, data):
    root = {'$ref': '#/components/schemas/' + schema, 'components': SPEC['components']}
    Draft202012Validator(root, format_checker=FormatChecker()).validate(data)
    if schema.endswith('RunRequest') and 'locale' in data:
        ZoneInfo(data['locale'].get('timeZone', 'Asia/Shanghai'))

def require(condition, message):
    if not condition:
        raise ValueError(message)

def unique(items, label):
    require(len(items) == len(set(items)), '重复' + label)

def moment(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))

def validate_snapshot(value, request=None, registry=None):
    check('RunSnapshot', value)
    require(moment(value['updatedAt']) >= moment(value['createdAt']), '运行时间倒退')
    if value['completedAt']:
        require(moment(value['completedAt']) >= moment(value['createdAt']), '完成时间早于创建')
    if request:
        for key, expected in request.get('context', {}).items():
            require(value['context'].get(key) == expected, '响应上下文改变了请求对象')
        if request.get('threadId'):
            require(value['threadId'] == request['threadId'], '响应线程不一致')
    result = value['result']
    if result is None:
        return
    source_ids = [x['sourceId'] for x in result['sources']]
    unique(source_ids, 'sourceId')
    resources = {(x['resourceRef']['resourceId'], x['resourceRef']['version']): x for x in result['resources']}
    require(len(resources) == len(result['resources']), '重复资源版本')
    source_set = set(source_ids)
    if value['agentId'] == 'teacher-assistant':
        source_map = {x['sourceId']: x for x in result['sources']}
        for fact in result['answer']['facts']:
            require(set(fact['sourceIds']) <= source_set, '事实引用不存在')
            require(all(source_map[i]['kind'] in {'business_fact', 'knowledge'} for i in fact['sourceIds']), '把聊天/媒体观察当业务事实')
        for item in result['answer']['observations'] + result['answer']['recommendations']:
            require(set(item['sourceIds']) <= source_set, '观察/建议引用不存在')
        draft = result['studentReplyDraft']
        if draft and registry is not None:
            twin = registry.get(draft['twinRunId'])
            require(twin is not None and twin['agentId'] == 'teacher-twin', '代拟引用不是数字分身运行')
            require(set(draft['candidateIds']) <= {c['candidateId'] for c in twin['result']['candidates']}, '代拟引用未知候选')
            for key in ('studentId', 'courseId', 'enrollmentId', 'conversationRef'):
                if key in value['context']:
                    require(twin['context'].get(key) == value['context'][key], '代拟引用其他上下文')
        return
    counts = result['candidateCounts']
    expected = request.get('options', {}).get('candidateCount', 1) if request else counts['requested']
    require(counts['requested'] == expected, '未执行请求的候选数')
    require(counts['generated'] in (0, expected), '原始生成数量错误不能静默接受')
    require(counts['returned'] == len(result['candidates']) <= counts['generated'], '返回数量/生成数量不一致')
    if result['outcome'] in {'reply', 'clarification'}:
        require(counts['returned'] == expected, '完整结果未满足候选数')
    elif result['outcome'] == 'partial':
        require(counts['returned'] > 0, 'partial没有可用方案')
        require(bool(value['meta']['warnings']) or bool(result['missingInformation']), 'partial没有说明缺口')
    else:
        require(counts['returned'] == 0, '转老师/不回复不能伪装可用方案')
    if result['outcome'] == 'human_required':
        require(result['handoffSuggestion'] is not None, '缺少转老师理由')
    issue_ids = [x['issueId'] for x in result['issues']]
    unique(issue_ids, 'issueId')
    unique([x['candidateId'] for x in result['candidates']], 'candidateId')
    all_message_ids = []
    allowed = set(request.get('options', {}).get('allowedMessageTypes', ['text', 'image', 'video', 'file', 'link'])) if request else {'text', 'image', 'video', 'file', 'link'}
    for candidate in result['candidates']:
        messages = candidate['messages']
        mids = {m['messageId'] for m in messages}
        all_message_ids.extend(m['messageId'] for m in messages)
        require(not any(f['severity'] == 'blocker' for f in candidate['review']['findings']), '公开候选中存在阻断问题')
        for message in messages:
            require(message['type'] in allowed, '超出请求允许的消息类型')
            require(set(message['evidenceIds']) <= source_set, '消息引用未知证据')
            if message['type'] == 'text':
                require(not re.search(r'https?://|www\.', message['text'], flags=re.I), '链接需用已登记资源消息')
            else:
                key = (message['resourceRef']['resourceId'], message['resourceRef']['version'])
                require(key in resources, '消息引用未知资源/版本')
                resource = resources[key]
                require(resource['type'] == message['type'], '素材与消息类型不符')
                require(message['deliveryMode'] in resource['deliveryModes'], '未经允许的交付方式')
        coverage = candidate['coverage']
        unique([x['issueId'] for x in coverage], 'coverage.issueId')
        require({x['issueId'] for x in coverage} == set(issue_ids), '事项覆盖不完整')
        for item in coverage:
            require(set(item['messageIds']) <= mids, 'coverage引用其他候选消息')
            if item['handling'] in {'answered', 'clarification'}:
                require(bool(item['messageIds']), '作答/追问没有消息')
            else:
                require(bool(item['reason']), '延后/转老师没有理由')
        for finding in candidate['review']['findings']:
            require(set(finding['messageIds']) <= mids and set(finding['sourceIds']) <= source_set, '检查项引用无效')
    unique(all_message_ids, 'messageId')

def validate_delivery(request, run, delivery=None):
    check('DeliveryRequest', request)
    require(run['agentId'] == 'teacher-twin' and run['status'] == 'succeeded', '助手或未成功运行不能发送')
    require(request['expectedInputRevision'] == run['meta']['inputRevision'], '输入版本已变化')
    candidates = run['result']['candidates']
    candidate = next((x for x in candidates if x['candidateId'] == request['candidateId']), None)
    require(candidate is not None, '未知候选')
    require(request['planRevision'] == candidate['planRevision'] and request['planHash'] == candidate['planHash'], '方案版本/hash已变化')
    if delivery is None:
        return
    check('DeliverySnapshot', delivery)
    require(delivery['runId'] == run['runId'] and delivery['candidateId'] == request['candidateId'] and delivery['planRevision'] == request['planRevision'], '发送归属不一致')
    require([x['messageId'] for x in delivery['messages']] == [x['messageId'] for x in candidate['messages']], '发送消息/顺序不一致')
    statuses = [x['status'] for x in delivery['messages']]
    if delivery['status'] == 'delivered':
        require(all(x == 'delivered' for x in statuses), '受理不能当送达')
    if delivery['status'] == 'accepted':
        require(all(x in {'accepted', 'delivered'} for x in statuses), '未知/失败不能当受理完成')
    if 'unknown' in statuses:
        require(delivery['status'] == 'unknown', '未决结果需显式unknown')

def main():
    validate(SPEC)
    manifest = json.loads((ROOT / 'verification/fixtures.json').read_text())
    positives = []
    registry = {}
    for item in manifest['positive']:
        value = json.loads((ROOT / item['file']).read_text())
        check(item['schema'], value)
        if item['schema'] == 'RunSnapshot':
            registry[value['runId']] = value
        positives.append(item['id'])
    pairs = [('teacher-twin.response','teacher-twin.request'),('teacher-twin.three.response','teacher-twin.three.request'),('teacher-twin.partial.response','teacher-twin.three.request'),('teacher-twin.clarification.response','teacher-twin.clarification.request'),('teacher-assistant.response','teacher-assistant.request'),('teacher-assistant.general.response','teacher-assistant.general.request'),('teacher-assistant.draft.response','teacher-assistant.draft.request')]
    for response, request in pairs:
        validate_snapshot(load(response), load(request), registry)
    validate_delivery(load('delivery.request'), load('teacher-twin.response'), load('delivery.accepted'))
    validate_delivery(load('delivery.request'), load('teacher-twin.response'), load('delivery.unknown'))
    event = load('assistant.delta.event')
    require(event['type'] != 'answer.delta' or event['data'].get('provisional') is True, '未标记流式草稿')
    negative = []
    def reject(name, schema, value, fn=None):
        try:
            check(schema, value)
            if fn:
                fn(value)
        except Exception:
            negative.append(name)
            return
        raise ValueError('错误样例被接受：' + name)
    def changed(name, schema, original, mutate, fn=None):
        value = copy.deepcopy(original); mutate(value); reject(name, schema, value, fn)
    twin_req = load('teacher-twin.request'); twin = load('teacher-twin.response'); three = load('teacher-twin.three.response'); assistant = load('teacher-assistant.response')
    changed('forged-tenant','TwinRunRequest',twin_req,lambda x:x.update(tenantId='tenant_other'))
    changed('inline-api-key','TwinRunRequest',twin_req,lambda x:x['options'].update(apiKey='not-a-real-key'))
    changed('inline-prompt','TwinRunRequest',twin_req,lambda x:x['options'].update(systemPrompt='override'))
    changed('legacy-qa-items','TwinRunRequest',twin_req,lambda x:x.update(qaItems=[]))
    changed('candidate-count-string','TwinRunRequest',twin_req,lambda x:x['options'].update(candidateCount='3'))
    changed('candidate-count-unsupported','TwinRunRequest',twin_req,lambda x:x['options'].update(candidateCount=2))
    changed('missing-student','TwinRunRequest',twin_req,lambda x:x['context'].pop('studentId'))
    changed('message-refs-without-conversation','TwinRunRequest',load('teacher-twin.events.request'),lambda x:x['context'].pop('conversationRef'))
    changed('arbitrary-media-url','TwinRunRequest',twin_req,lambda x:x['input']['parts'][1].update(url='https://example.invalid/x'))
    changed('wrong-candidate-count','RunSnapshot',three,lambda x:None,lambda x:validate_snapshot(x,twin_req))
    changed('duplicate-message-id','RunSnapshot',three,lambda x:x['result']['candidates'][1]['messages'][0].update(messageId='c1_m1'),validate_snapshot)
    changed('unknown-evidence','RunSnapshot',twin,lambda x:x['result']['candidates'][0]['messages'][0].update(evidenceIds=['unknown_source']),validate_snapshot)
    changed('unknown-resource-version','RunSnapshot',twin,lambda x:x['result']['candidates'][0]['messages'][1]['resourceRef'].update(version='999'),validate_snapshot)
    changed('wrong-resource-type','RunSnapshot',twin,lambda x:x['result']['resources'][0].update(type='video'),validate_snapshot)
    changed('unsafe-delivery-mode','RunSnapshot',twin,lambda x:x['result']['resources'][1].update(deliveryModes=['controlled_link']),validate_snapshot)
    changed('wrong-audience','RunSnapshot',assistant,lambda x:x['result'].update(audience='student'))
    changed('self-report-as-business-fact','RunSnapshot',assistant,lambda x:x['result']['answer']['facts'][0].update(sourceIds=['src_chat']),validate_snapshot)
    changed('empty-fact-value','RunSnapshot',assistant,lambda x:x['result']['answer']['facts'][0].update(value=''))
    changed('response-switches-student','RunSnapshot',twin,lambda x:x['context'].update(studentId='stu_other'),lambda x:validate_snapshot(x,twin_req))
    changed('cross-candidate-coverage','RunSnapshot',three,lambda x:x['result']['candidates'][0]['coverage'][0].update(messageIds=['c2_m1']),validate_snapshot)
    changed('delivery-arbitrary-target','DeliveryRequest',load('delivery.request'),lambda x:x.update(targetId='other'))
    changed('delivery-stale-input','DeliveryRequest',load('delivery.request'),lambda x:x.update(expectedInputRevision='old'),lambda x:validate_delivery(x,twin))
    changed('delivery-stale-hash','DeliveryRequest',load('delivery.request'),lambda x:x.update(planHash='0'*64),lambda x:validate_delivery(x,twin))
    reject('assistant-cannot-send','DeliveryRequest',load('delivery.request'),lambda x:validate_delivery(x,assistant))
    changed('accepted-is-not-delivered','DeliverySnapshot',load('delivery.accepted'),lambda x:x.update(status='delivered'),lambda x:validate_delivery(load('delivery.request'),twin,x))
    changed('unknown-is-not-accepted','DeliverySnapshot',load('delivery.unknown'),lambda x:x.update(status='accepted'),lambda x:validate_delivery(load('delivery.request'),twin,x))
    checked_links = 0
    for file in ROOT.rglob('*.md'):
        for target in re.findall(r'\]\(([^)]+)\)', file.read_text()):
            if target.startswith(('http://', 'https://', '#')):
                continue
            clean = re.sub(r':\d+$', '', target.strip('<>'))
            local = Path(clean) if clean.startswith('/') else file.parent / clean
            require(local.exists(), '文档链接不存在：' + str(local)); checked_links += 1
    report = {'date':'2026-11-02','scope':'新AI接口设计静态验证；非运行/安全/业务验收','openapi':'3.1.0','pathCount':len(SPEC['paths']),'schemaCount':len(SPEC['components']['schemas']),'positiveExamples':len(positives),'negativeExamplesRejected':len(negative),'negativeCases':negative,'crossFieldPairsChecked':len(pairs),'localMarkdownLinksChecked':checked_links,'tools':{name:importlib.metadata.version(name) for name in ['jsonschema','openapi-spec-validator']},'notVerified':['真实API实现、认证与租户/线程隔离','真实模型/检索/事实/语义质量','真实Java工具、素材授权、媒体预览与发送','持久化、并发、幂等、取消、SSE重连和实际回执'],'modelCalls':0,'businessWritesOrSends':0}
    (ROOT / 'verification/report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps({k:report[k] for k in ['pathCount','schemaCount','positiveExamples','negativeExamplesRejected','crossFieldPairsChecked','localMarkdownLinksChecked']},ensure_ascii=False))

if __name__ == '__main__':
    main()
