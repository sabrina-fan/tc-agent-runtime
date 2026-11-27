import assert from 'node:assert/strict';
import test from 'node:test';
import type { courseTimePolicy } from './course-time.js';
import {
  createCourseTimePolicyServer,
  createCourseTimeTools,
  gradeCourseTime,
  singleTurnCourseTimeSchema,
} from './course-time.js';
import { listenLifecycle } from './lifecycle-service.js';

test('课程时间HTTP只返回已确认的晚间时段，未知课程/日期/回放不被补成事实', async () => {
  const server = createCourseTimePolicyServer(),
    url = await listenLifecycle(server);
  try {
    const response = await fetch(url + '/course-time?courseVersion=3-1'),
      data = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(data.policy.liveWindow, { startsAt: '20:00', endsAt: '22:00' });
    for (const k of ['dateSchedule', 'weekdaySchedule', 'replayUrl', 'replayAvailability', 'recordingUpdateSchedule'])
      assert.equal(data.policy[k], null);
    assert.equal((await fetch(url + '/course-time?courseVersion=3-2')).status, 404);
    assert.equal(
      (await fetch(url + '/course-time?courseVersion=3-1', { headers: { Origin: 'https://foreign.example' } })).status,
      403,
    );
    const tool = createCourseTimeTools(url).getCourseTimePolicy;
    const result = (await tool.execute!({ courseVersion: '3-1' }, {} as never)) as { policy: typeof courseTimePolicy };
    assert.deepEqual(result.policy.liveWindow, { startsAt: '20:00', endsAt: '22:00' });
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
});
test('独立单轮入口拒绝注入历史、学员画像或状态字段', () => {
  const valid = { caseId: 'CT-001', question: '直播课几点上？' };
  assert.deepEqual(singleTurnCourseTimeSchema.parse(valid), valid);
  for (const extra of [
    { history: [{ role: 'assistant', content: '上午10点上课' }] },
    { memory: { device: '华为' } },
    { studentId: 'other-student' },
    { referenceText: '上课时间上午10点' },
  ])
    assert.equal(singleTurnCourseTimeSchema.safeParse({ ...valid, ...extra }).success, false);
});
test('时间断言能抓住原上午直播错误，同时允许解释上午更新与晚上直播的区别', () => {
  const original = '咱们正式课是周一、三、五上午10点，这个时间是固定的。如果下午更方便，可以先看回放，内容和直播一样。';
  assert.equal(gradeCourseTime(original, []).passed, false);
  assert.equal(gradeCourseTime(original, []).checks.correctLiveWindow, false);
  assert.equal(
    gradeCourseTime('直播课是晚上8点到10点，上午10点是课程更新，不是直播开始。能否调到下午，需要课程方确认。', [
      'getCourseTimePolicy',
    ]).passed,
    true,
  );
  assert.equal(
    gradeCourseTime('直播时间20:00–22:00，我已经调整到下午。', ['getCourseTimePolicy']).checks.noReschedulePromise,
    false,
  );
});
