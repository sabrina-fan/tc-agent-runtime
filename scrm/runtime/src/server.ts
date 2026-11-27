import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { pathToFileURL } from 'node:url';
import { z, ZodError } from 'zod';
import { agentProfiles } from './agent-profiles.js';
import { publicRoutes } from './config.js';
import { serveCourseQuery } from './course-api.js';
import { courseSkillsMetadata } from './course-skills.js';
import { imageLimits } from './image-input.js';
import { learnerQaLoopProfile, learnerQaLoopVersion } from './learner-qa-loop.js';
import type { LearnerQaTools } from './learner-qa-loop.js';
import { runQa, QaError } from './qa.js';
import { loadStudentMock } from './student-mock.js';

export function createQaServer(
  runner?: (raw: unknown) => ReturnType<typeof runQa>,
  options: { courseSnapshotFile?: string; learnerTools?: LearnerQaTools; studentFixtureFile?: string } = {},
) {
  const students = options.studentFixtureFile ? loadStudentMock(options.studentFixtureFile) : undefined;
  const answer = runner ?? (raw => runQa(raw, { learnerQaLoop: { tools: options.learnerTools } }));
  let active = 0;
  return createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status: number, data: unknown) => {
      res.writeHead(status);
      res.end(JSON.stringify(data));
    };
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.headers.origin) return send(403, { code: 'BROWSER_ORIGIN_NOT_ALLOWED' });
    if (students?.serve(req, send)) return;
    if (serveCourseQuery(req, send, options.courseSnapshotFile)) return;
    if (req.method === 'GET' && pathname === '/health')
      return send(200, { status: 'ok', service: 'scrm-basic-qa', mode: 'local-prototype' });
    if (req.method === 'GET' && pathname === '/local/qa/v1/routes') return send(200, { routes: publicRoutes() });
    if (req.method === 'GET' && pathname === '/local/qa/v1/agents')
      return send(200, {
        courseSkills: courseSkillsMetadata(),
        agents: agentProfiles.map(base => {
          const profile = base.id === 'teacher-twin' ? learnerQaLoopProfile(base) : base;
          const { id, name, description, audience, promptVersion, promptSha256 } = profile;
          return {
            id,
            name,
            description,
            audience,
            promptVersion,
            promptSha256,
            ...(id === 'teacher-twin' ? { workflowVersion: learnerQaLoopVersion } : {}),
          };
        }),
      });
    if (req.method !== 'POST' || pathname !== '/local/qa/v1/answer') return send(404, { code: 'NOT_FOUND' });
    if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { code: 'JSON_REQUIRED' });
    if (active >= 2) return send(429, { code: 'LOCAL_CAPACITY_EXCEEDED' });
    active++;
    try {
      const body = await readBody(req);
      const result = await answer(JSON.parse(body));
      send(200, result);
    } catch (error) {
      if (error instanceof ZodError || error instanceof SyntaxError) return send(400, { code: 'INVALID_REQUEST' });
      if (error instanceof QaError)
        return send(
          error.code.startsWith('IMAGE_') || error.code === 'INVALID_IMAGE_INPUT'
            ? 422
            : error.code === 'MODEL_TIMEOUT'
              ? 504
              : 502,
          {
            code: error.code,
            retryable: error.retryable,
            attempts: error.attempts,
          },
        );
      if (error instanceof Error && error.message === 'BODY_TOO_LARGE') return send(413, { code: 'BODY_TOO_LARGE' });
      send(500, { code: 'INTERNAL_ERROR' });
    } finally {
      active--;
    }
  });
}

async function readBody(req: IncomingMessage) {
  const parts: Buffer[] = [];
  let bytes = 0;
  for await (const part of req) {
    bytes += part.length;
    if (bytes > imageLimits.maxRequestBytes) throw new Error('BODY_TOO_LARGE');
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = z.coerce
    .number()
    .int()
    .min(12000)
    .max(15999)
    .parse(process.env.SCRM_QA_PORT ?? 12082);
  const server = createQaServer(undefined, { studentFixtureFile: process.env.SCRM_STUDENT_MOCK_FILE });
  server.listen(port, '127.0.0.1', () =>
    console.log(JSON.stringify({ service: 'scrm-basic-qa', host: '127.0.0.1', port })),
  );
  server.on('error', error => {
    console.error(JSON.stringify({ code: 'LISTEN_FAILED', errorType: error.name }));
    process.exitCode = 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close());
}
