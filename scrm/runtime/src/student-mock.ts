import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { serveCourseQuery } from './course-api.js';
import { getPlanEntitlements, planCatalogResultSchema, planIdSchema } from './plan-entitlement-catalog.js';
import { contentDigest, traceAsync } from './trace.js';

export const studentApiPrefix = '/local/student/v1';
const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
export const mockStudentSchema = z
  .strictObject({
    studentId: idSchema,
    tenantId: z.literal('mock-tenant-3-1'),
    displayName: z.string().min(1).max(100),
    campId: idSchema,
    conversationId: idSchema,
    courseId: idSchema,
    planId: planIdSchema.nullable(),
    membershipStatus: z.enum(['active', 'expired', 'unknown']),
    planEvidence: z.strictObject({
      kind: z.enum(['group-title-assumption', 'manual-simulation', 'unknown']),
      label: z.string().max(100),
      sourceRef: z.string().min(1).max(100),
      observedAt: z.string().min(1).max(100),
      productionVerified: z.literal(false),
    }),
    validFrom: z.iso.datetime({ offset: true }).nullable(),
    validUntil: z.iso.datetime({ offset: true }).nullable(),
    orderRef: z.literal(null),
    paidAmountCny: z.literal(null),
  })
  .superRefine((student, context) => {
    if (student.planEvidence.kind === 'unknown' && student.planId !== null)
      context.addIssue({ code: 'custom', message: '未知档位不能默认分配套餐', path: ['planId'] });
    if (student.validFrom && student.validUntil && Date.parse(student.validFrom) >= Date.parse(student.validUntil))
      context.addIssue({ code: 'custom', message: '有效期结束必须晚于开始', path: ['validUntil'] });
  });
export const studentFixtureSchema = z
  .strictObject({
    schemaVersion: z.literal('student-mock.v1'),
    revision: z.string().min(1),
    generatedAt: z.iso.datetime({ offset: true }),
    students: z.array(mockStudentSchema).min(1).max(1000),
  })
  .superRefine((fixture, context) => {
    if (new Set(fixture.students.map(s => s.studentId)).size !== fixture.students.length)
      context.addIssue({ code: 'custom', message: '模拟学员ID必须唯一', path: ['students'] });
  });
const sourceSchema = z.object({
  mode: z.literal('local-student-mock'),
  simulated: z.literal(true),
  productionVerified: z.literal(false),
  historicalStateVerified: z.literal(false),
  revision: z.string(),
  fixtureRevision: z.string(),
  catalogRevision: z.string(),
  asOf: z.string().nullable(),
});
export const studentProfileResultSchema = z.object({
  ok: z.literal(true),
  source: sourceSchema,
  data: mockStudentSchema,
});
export const studentEntitlementsResultSchema = z.object({
  ok: z.literal(true),
  source: sourceSchema,
  scope: z.literal('simulated-student-entitlements'),
  data: z.object({
    studentId: idSchema,
    tenantId: z.literal('mock-tenant-3-1'),
    membership: z.object({
      planId: planIdSchema.nullable(),
      status: z.enum(['active', 'expired', 'unknown']),
      validFrom: z.string().nullable(),
      validUntil: z.string().nullable(),
      orderRef: z.literal(null),
      paidAmountCny: z.literal(null),
      remainingUsage: z.literal(null),
    }),
    standardTerms: planCatalogResultSchema.nullable(),
    resourceAccess: z.literal('not-verified'),
    note: z.string(),
  }),
});
const errorSchema = z.object({
  ok: z.literal(false),
  code: z.enum(['STUDENT_NOT_FOUND', 'INVALID_STUDENT_QUERY', 'READ_ONLY_STUDENT_API', 'STUDENT_API_UNAVAILABLE']),
  message: z.string(),
});
export const studentMockInstructions = `
本轮启用了本地学员资料与个人权益模拟。问本人档位先调用getStudentProfile；问本人陪跑、次数或套餐服务先调用getStudentEntitlements。
工具只查询服务器绑定的本学员。source.simulated=true，档位可能来自群名线索；属于实验配置，不是已核订单或当前真实权限。
可以解释本轮模拟档位对应的标准权益，并简短标明“按本次模拟档位”。价格是目录标价，不是本人实付；次数是套餐总量，不是剩余量。有效期、实际订单、剩余次数、资源访问和历史购买条件未知时保持未知。
不要向学员输出内部ID、路径或工具名称，不把个人权益写进历史案例库或长期记忆充当已核业务事实。
`;

/** Load once per scoped server; later edits cannot change an in-flight run. */
export function loadStudentMock(file: string, asOf?: string) {
  if (asOf) z.iso.datetime({ offset: true }).parse(asOf);
  const fixture = studentFixtureSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  const catalogRevision = getPlanEntitlements().source.revision;
  const source = sourceSchema.parse({
    mode: 'local-student-mock',
    simulated: true,
    productionVerified: false,
    historicalStateVerified: false,
    revision: contentDigest({ fixture, catalogRevision }),
    fixtureRevision: fixture.revision,
    catalogRevision,
    asOf: asOf ?? null,
  });
  const students = new Map(fixture.students.map(s => [s.studentId, s]));
  function membershipStatus(student: z.infer<typeof mockStudentSchema>) {
    const time = asOf ? Date.parse(asOf) : Date.now();
    return student.validFrom && time < Date.parse(student.validFrom)
      ? ('unknown' as const)
      : student.validUntil && time >= Date.parse(student.validUntil)
        ? ('expired' as const)
        : student.membershipStatus;
  }
  function profile(id: string) {
    const student = students.get(id);
    return student
      ? studentProfileResultSchema.parse({
          ok: true,
          source,
          data: { ...student, membershipStatus: membershipStatus(student) },
        })
      : undefined;
  }
  function entitlements(id: string) {
    const student = students.get(id);
    if (!student) return;
    const { studentId, tenantId, planId, validFrom, validUntil, orderRef, paidAmountCny } = student;
    // An optional simulated validity interval is applied at the request's asOf, never to real business access.
    const evaluatedStatus = membershipStatus(student);
    return studentEntitlementsResultSchema.parse({
      ok: true,
      source,
      scope: 'simulated-student-entitlements',
      data: {
        studentId,
        tenantId,
        membership: {
          planId,
          status: evaluatedStatus,
          validFrom,
          validUntil,
          orderRef,
          paidAmountCny,
          remainingUsage: null,
        },
        standardTerms: planId ? getPlanEntitlements([planId]) : null,
        resourceAccess: 'not-verified',
        note: '本地模拟：档位与会员状态为实验配置，标准条款来自当前版本目录，未核历史购买条件。标价不是实付，总次数不是剩余次数，有效期未知时不推算；不能据此开通资源或承诺实际权益。',
      },
    });
  }
  function serve(req: IncomingMessage, send: (status: number, data: unknown) => void) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith(studentApiPrefix + '/')) return false;
    if (req.headers.origin) {
      send(403, { ok: false, code: 'BROWSER_ORIGIN_NOT_ALLOWED' });
      return true;
    }
    if (req.method !== 'GET') {
      send(405, { ok: false, code: 'READ_ONLY_STUDENT_API', message: '本地模拟接口只读。' });
      return true;
    }
    if (url.search) {
      send(400, { ok: false, code: 'INVALID_STUDENT_QUERY', message: '使用路径中的本地学员ID，无需额外查询字段。' });
      return true;
    }
    if (url.pathname === studentApiPrefix + '/students') {
      send(200, {
        ok: true,
        source,
        data: fixture.students.map(s => ({
          studentId: s.studentId,
          displayName: s.displayName,
          campId: s.campId,
          planId: s.planId,
        })),
      });
      return true;
    }
    const match = url.pathname.match(/^\/local\/student\/v1\/students\/([a-zA-Z0-9_-]{1,100})(\/entitlements)?$/);
    const result = match && (match[2] ? entitlements(match[1]) : profile(match[1]));
    send(
      result ? 200 : 404,
      result || { ok: false, code: 'STUDENT_NOT_FOUND', message: '没有对应的本地模拟学员；不能默认指定套餐。' },
    );
    return true;
  }
  return { source, profile, entitlements, serve };
}

export function createStudentMockTools(baseUrl: string, studentId: string, expectedRevision: string) {
  idSchema.parse(studentId);
  const base = new URL(baseUrl);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password)
    throw new Error('STUDENT_MOCK_LOOPBACK_REQUIRED');
  const unavailable = () => ({
    ok: false as const,
    code: 'STUDENT_API_UNAVAILABLE' as const,
    message: '未取得本学员的模拟资料，不能据此推断档位或个人实际权益。',
  });
  async function query(kind: 'profile' | 'entitlements') {
    return traceAsync('student.mock.http', { studentId, kind, revision: expectedRevision }, async () => {
      try {
        const path = `${studentApiPrefix}/students/${studentId}${kind === 'entitlements' ? '/entitlements' : ''}`;
        const response = await fetch(new URL(path, base), { signal: AbortSignal.timeout(8000), redirect: 'error' });
        if (!response.ok) return unavailable();
        const schema = kind === 'profile' ? studentProfileResultSchema : studentEntitlementsResultSchema;
        const result = schema.parse(await response.json());
        if (result.data.studentId !== studentId || result.source.revision !== expectedRevision) return unavailable();
        return result;
      } catch {
        return unavailable();
      }
    });
  }
  return {
    getStudentProfile: createTool({
      id: 'get-student-profile',
      description: '只读查询服务器绑定的本学员本地模拟资料、营期和档位线索。无需传学员ID；模拟结果不是已核订单。',
      inputSchema: z.strictObject({}),
      outputSchema: z.union([studentProfileResultSchema, errorSchema]),
      execute: async () => studentProfileResultSchema.or(errorSchema).parse(await query('profile')),
    }),
    getStudentEntitlements: createTool({
      id: 'get-student-entitlements',
      description:
        '只读查询本学员模拟档位对应的标准权益。返回模拟标志、目录版本和未知有效期/订单/剩余次数；不证明真实访问权限。',
      inputSchema: z.strictObject({}),
      outputSchema: z.union([studentEntitlementsResultSchema, errorSchema]),
      execute: async () => studentEntitlementsResultSchema.or(errorSchema).parse(await query('entitlements')),
    }),
  };
}

export function createStudentMockServer(file: string, asOf?: string) {
  const mock = loadStudentMock(file, asOf);
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status: number, data: unknown) => {
      res.writeHead(status);
      res.end(JSON.stringify(data));
    };
    if (req.headers.origin) return send(403, { ok: false, code: 'BROWSER_ORIGIN_NOT_ALLOWED' });
    if (req.method === 'GET' && req.url === '/health')
      return send(200, { status: 'ok', service: 'scrm-student-mock', source: mock.source });
    if (mock.serve(req, send) || serveCourseQuery(req, send)) return;
    send(404, { ok: false, code: 'NOT_FOUND' });
  });
  return { server, mock };
}
