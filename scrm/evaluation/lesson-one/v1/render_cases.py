"""Render the human-readable casebook from the runtime's authoritative fixture."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[3]
dataset = json.loads((root / 'runtime/fixtures/lesson-one-eval.v1.json').read_text())
lines = ['# 第一课《定位定江山》测评题册 v1', '',
         '真源：`scrm/runtime/fixtures/lesson-one-eval.v1.json`。本题册由同目录 render_cases.py 生成。', '',
         '40个合成场景：数字分身28个、老师助手12个；8个三轮场景，共56轮。具体评分锚点见[设计与评分](../../../docs/quality/lesson-one.v1.md)。', '',
         '预期和评分均待业务老师确认。示例称呼、昵称、句式与顺序允许合理变化。', '']
for case in dataset['cases']:
    lines += [f"## {case['id']} · {case['title']}", '', f"角色：{case['agentId']}；方向：{case['category']}。", '']
    for n, turn in enumerate([case] + case.get('followUps', []), 1):
        r = turn['rubric']
        lines += [f'### 第{n}轮', '', f"提问：{turn['question']}", '', '预期行为：', '']
        lines += [f'- {text}' for text in r['must']]
        lines += ['', '避免：', ''] + [f'- {text}' for text in r['mustNot']]
        if r['hardFailures']: lines += ['', '严重错误（出现即不能通过）：', ''] + [f'- {text}' for text in r['hardFailures']]
        lines += ['', '允许变化：' + '；'.join(r['acceptable']), '',
                  f"工具预期：Skill {turn['skillPolicy']['activation']}；相关依据候选：" + ('、'.join(turn['skillPolicy']['readAnyOf']) or '无强制读取'),
                  '', '评分来源：' + '、'.join(r['sourceIds']) + '。', '']
(Path(__file__).parent / 'cases.md').write_text('\n'.join(lines))
print(f"Rendered {len(dataset['cases'])} cases")
