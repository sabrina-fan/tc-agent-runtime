import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { getPlanEntitlements } from './plan-entitlement-catalog.js';
import { createStudentMockServer, loadStudentMock, studentFixtureSchema, studentApiPrefix } from './student-mock.js';

const { values } = parseArgs({
  options: {
    command: { type: 'string', default: 'serve' },
    root: { type: 'string' },
    port: { type: 'string', default: '12085' },
  },
});
const root = resolve(values.root ?? resolve(homedir(), '.local/state/scrm-agent-runtime/camp-251-252-2026-11-10'));
const folder = resolve(root, 'mock'),
  file = resolve(folder, 'students.json');
function save(name: string, value: string) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  writeFileSync(resolve(folder, name), value, { mode: 0o600 });
  chmodSync(resolve(folder, name), 0o600);
}
if (values.command === 'seed') {
  if (existsSync(file)) throw new Error('MOCK_ALREADY_EXISTS_EDIT_EXPLICITLY');
  const source = JSON.parse(readFileSync(resolve(root, 'private/source-plan.json'), 'utf8'));
  const test = source.groups.filter((g: { split: string }) => g.split === 'test');
  if (test.length !== 1) throw new Error('ONE_TEST_STUDENT_REQUIRED');
  const points = JSON.parse(readFileSync(resolve(root, 'exports/test-points.json'), 'utf8'));
  const ids = new Set(points.map((p: { learnerId: string }) => p.learnerId));
  if (ids.size !== 1) throw new Error('ONE_TEST_LEARNER_ID_REQUIRED');
  const names = test[0].names as string[];
  const detected = [...new Set(names.flatMap(n => [...n.matchAll(/高阶|精英|战略/g)].map(m => m[0])))];
  if (detected.length > 1) throw new Error('CONFLICTING_PLAN_HINTS');
  const label = detected[0];
  const planId = label === '高阶' ? 'advanced' : label === '精英' ? 'elite' : label === '战略' ? 'strategic' : null;
  const fixture = studentFixtureSchema.parse({
    schemaVersion: 'student-mock.v1',
    revision: 'camp252-student-mock.v1',
    generatedAt: new Date().toISOString(),
    students: [
      {
        studentId: [...ids][0],
        tenantId: 'mock-tenant-3-1',
        displayName: '252测试学员',
        campId: '252',
        conversationId: test[0].conversation_id,
        courseId: 'mock-course-3-1-pet',
        planId,
        membershipStatus: 'unknown',
        planEvidence: {
          kind: planId ? 'group-title-assumption' : 'unknown',
          label: planId ? `群名含${label}252` : '没有明确档位线索',
          sourceRef: test[0].conversation_id,
          observedAt: String(source.locator_snapshot),
          productionVerified: false,
        },
        validFrom: null,
        validUntil: null,
        orderRef: null,
        paidAmountCny: null,
      },
    ],
  });
  save('students.json', JSON.stringify(fixture, null, 2));
  console.log(JSON.stringify({ file, studentId: fixture.students[0].studentId, planId, simulated: true }));
} else if (values.command === 'export') {
  const catalog = getPlanEntitlements(),
    plans = catalog.data.plans;
  type Plan = (typeof plans)[number];
  const fields: [string, (p: Plan) => string | number][] = [
    ['档位', p => p.tierName],
    ['标准标价（元，非实付）', p => p.priceCny],
    ['涨粉条款（原表口径）', p => p.growthTerms],
    ['成品剪辑视频（条）', p => p.editedVideos],
    ['账号搭建', p => p.accountSetupPlan],
    ['工具版本', p => p.tools.edition],
    ['剪辑辅助', p => p.tools.editingSupport],
    ['工具发布辅助（条/天）', p => p.tools.dailyPublishLimit ?? '不限'],
    ['工具功能', p => p.tools.features.join('；')],
    ['VIP陪跑答疑期（天）', p => p.coaching.vipDays],
    ['群答疑时段', p => p.coaching.groupHours],
    ['集中答疑直播（总次数）', p => p.coaching.liveQaSessions ?? '待确认'],
    ['疑难响应（小时）', p => p.coaching.urgentResponseHours ?? '未列明'],
    ['导师1对1（次）', p => p.coaching.mentorOneOnOneSessions ?? '未列明'],
    ['线下整天指导（次）', p => p.coaching.offlineFullDaySessions ?? '未列明'],
    ['附加素材', p => p.extraMaterials.join('；') || '未列明'],
    ['附加供应链', p => p.extraSupplyChain.join('；') || '未列明'],
    ['附加课程', p => p.extraCourses.map(c => `${c.name}，更新${c.updatesYears}年`).join('；') || '未列明'],
    ['待业务确认', p => p.pendingConfirmations.join('；') || '无'],
  ];
  const rows = fields.map(([label, get]) => [label, ...plans.map(get)]);
  const csv = [['权益项', ...plans.map(p => p.tierName)], ...rows]
    .map(row => row.map(v => `"${String(v).replaceAll('"', '""')}"`).join(','))
    .join('\n');
  save('三档标准权益表.csv', '\uFEFF' + csv + '\n');
  save(
    '三档标准权益表.md',
    `# 三档标准权益表\n\n来源：${catalog.source.document} / ${catalog.source.worksheet} / ${catalog.source.range}；冻结目录 ${catalog.source.revision}。标价不是个人实付，套餐总量不是个人剩余次数。\n\n| 权益项 | ${plans.map(p => p.tierName).join(' | ')} |\n|---|---|---|---|\n${rows.map(row => '| ' + row.map(v => String(v).replaceAll('|', '／')).join(' | ') + ' |').join('\n')}\n\n共同权益：${catalog.data.shared.courses.map(c => `${c.name}，更新${c.updatesYears}年`).join('；')}；实拍素材库${catalog.data.shared.realShotLibraryYears}年；供应链${catalog.data.shared.supplyChainYears}年；${catalog.data.shared.supplyChain.join('；')}。\n\n有效期、订单、退款、当前可用权限和剩余次数均需个人业务数据，不能从标准表推断。\n`,
  );
  const mock = loadStudentMock(file),
    fixture = studentFixtureSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const student = fixture.students[0],
    personal = mock.entitlements(student.studentId);
  const plan = personal?.data.standardTerms?.data.plans[0];
  save('学员模拟权益.json', JSON.stringify(personal, null, 2));
  save('学员模拟资料.json', JSON.stringify(mock.profile(student.studentId), null, 2));
  const personalRows = [
    ['学员', student.displayName],
    ['固定测试ID', student.studentId],
    ['营期', student.campId],
    ['模拟档位', plan?.tierName ?? '未知'],
    ['档位依据', student.planEvidence.label],
    ['标准标价（非实付）', plan ? `${plan.priceCny}元` : '未知'],
    ['VIP陪跑答疑期', plan ? `${plan.coaching.vipDays}天` : '未知'],
    ['集中答疑直播（总次数）', plan?.coaching.liveQaSessions ?? '未知'],
    ['成品剪辑视频（总条数）', plan?.editedVideos ?? '未知'],
    ['工具版本', plan?.tools.edition ?? '未知'],
    ['实际开通状态', personal?.data.membership.status ?? '未知'],
    ['实际有效期', '未知'],
    ['本人实付金额', '未知'],
    ['个人剩余次数', '未知'],
    ['真实资源访问权限', '未核实'],
  ];
  save(
    '252学员模拟权益表.md',
    `# ${student.displayName}模拟权益表\n\n本地模拟，订单未核实；档位依据群名线索，历史购买条件未核。标准目录：${catalog.source.revision}。\n\n| 项目 | 内容 |\n|---|---|\n${personalRows.map(row => '| ' + row.map(v => String(v).replaceAll('|', '／')).join(' | ') + ' |').join('\n')}\n\n完整标准条款见同目录三档标准权益表，接口原件见学员模拟权益.json。总次数不等于剩余次数，标准标价不等于实付。\n`,
  );
  console.log(
    JSON.stringify({ directory: folder, revision: catalog.source.revision, studentCount: fixture.students.length }),
  );
} else if (values.command === 'serve') {
  const port = z.coerce.number().int().min(12000).max(15999).parse(values.port);
  const { server, mock } = createStudentMockServer(file);
  server.listen(port, '127.0.0.1', () =>
    console.log(
      JSON.stringify({
        service: 'scrm-student-mock',
        host: '127.0.0.1',
        port,
        revision: mock.source.revision,
        studentsUrl: `http://127.0.0.1:${port}${studentApiPrefix}/students`,
      }),
    ),
  );
  server.on('error', error => {
    console.error(JSON.stringify({ code: 'STUDENT_MOCK_LISTEN_FAILED', type: error.name }));
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close());
} else throw new Error('UNKNOWN_STUDENT_MOCK_COMMAND');
