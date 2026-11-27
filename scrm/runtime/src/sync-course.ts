import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { snapshotSchema, templateSchema } from './course-contract.js';
import { snapshotPath } from './course-data.js';

const { values } = parseArgs({ options: { from: { type: 'string' } } });
if (!values.from)
  throw new Error(
    'Use: pnpm --filter @tongchong/scrm-runtime course:sync --from /absolute/path/scrm-get-response.json',
  );
const raw = JSON.parse(readFileSync(resolve(values.from), 'utf8'));
if ('code' in raw && raw.code !== 0) throw new Error('SCRM_EXPORT_NOT_SUCCESSFUL');
const template = templateSchema.parse(raw.data ?? raw);
const snapshot = snapshotSchema.parse({
  schemaVersion: 'course-snapshot.v1',
  syncedAt: new Date().toISOString(),
  sourceSystem: 'scrm-test',
  sourceSha256: createHash('sha256').update(JSON.stringify(template)).digest('hex'),
  template,
});
const target = resolve(snapshotPath());
if (target.startsWith(resolve(import.meta.dirname, '..', '..', '..') + '/'))
  throw new Error('SNAPSHOT_MUST_BE_OUTSIDE_REPOSITORY');
mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
const temp = target + '.' + randomUUID() + '.tmp';
writeFileSync(temp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 });
renameSync(temp, target);
chmodSync(target, 0o600);
console.log(
  JSON.stringify({
    status: 'synced',
    templateName: template.name,
    revision: template.revision,
    weeks: template.weeks.length,
    lessons: template.weeks.flatMap(week => week.days).filter(Boolean).length,
    syncedAt: snapshot.syncedAt,
  }),
);
