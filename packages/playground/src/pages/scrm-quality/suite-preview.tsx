import { Badge } from '@mastra/playground-ui/components/Badge';
import type { SuitePreview } from '../../../../../scrm/runtime/src/eval-suites';
import { Disclosure } from './disclosure';

export function SuitePreviewView({ suite }: { suite: SuitePreview }) {
  return (
    <div className="border-y border-border">
      <Disclosure title="题目与评分标准">
        <p className="text-muted-foreground my-3">
          {suite.name} · 数据集版本 {suite.version} · {suite.cases.length} 个场景
        </p>
        {suite.rubric && (
          <Disclosure title="五维评分锚点与来源">
            <p className="my-3">{suite.rubric.passRule}</p>
            {Object.entries(suite.rubric.anchors).map(([name, anchors]) => (
              <div key={name} className="mb-3">
                <p className="text-subheading">
                  {
                    { facts: '事实', coverage: '任务完成', usefulness: '可用性', tone: '沟通', boundaries: '边界' }[
                      name
                    ]
                  }
                </p>
                {Object.entries(anchors).map(([score, text]) => (
                  <p key={score}>
                    {score} 分：{text}
                  </p>
                ))}
              </div>
            ))}
            {suite.rubric.sources.map(source => (
              <p key={source.id} className="my-2">
                {source.id}：{source.basis}
              </p>
            ))}
          </Disclosure>
        )}
        <div className="flex flex-col gap-3">
          {suite.cases.map(item => (
            <div key={item.id} className="border-t border-border">
              <Disclosure
                title={
                  <>
                    <span className="text-muted-foreground">{item.id}</span>
                    <span className="flex-1">{item.title ?? item.category}</span>
                    <Badge variant="neutral" emphasis="subtle">
                      {1 + (item.followUps?.length ?? 0)} 轮
                    </Badge>
                  </>
                }
              >
                {[item, ...(item.followUps ?? [])].map((turn, index) => (
                  <div key={index} className="my-3 flex flex-col gap-3 border-l border-border pl-5 text-body">
                    <p className="text-subheading">
                      第 {index + 1} 轮：{turn.question}
                    </p>
                    <ul className="list-disc pl-5">
                      {(turn.rubric?.must ?? turn.criteria).map(text => (
                        <li key={text}>预期：{text}</li>
                      ))}
                    </ul>
                    {turn.rubric?.mustNot.map(text => (
                      <p key={text}>避免：{text}</p>
                    ))}
                    {turn.rubric?.hardFailures.map(text => (
                      <p key={text}>严重错误：{text}</p>
                    ))}
                    {turn.rubric?.acceptable.map(text => (
                      <p key={text} className="text-muted-foreground">
                        可接受：{text}
                      </p>
                    ))}
                    {turn.skillPolicy && (
                      <p className="text-muted-foreground">
                        Skill：
                        {
                          { required: '应加载', forbidden: '不应加载', optional: '可按需加载' }[
                            turn.skillPolicy.activation
                          ]
                        }
                        {turn.skillPolicy.readAnyOf.length
                          ? `；需读取相关依据：${turn.skillPolicy.readAnyOf.join('、')}`
                          : ''}
                      </p>
                    )}
                  </div>
                ))}
              </Disclosure>
            </div>
          ))}
        </div>
      </Disclosure>
    </div>
  );
}
