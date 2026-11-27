import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertPrivateFile } from './private-file.js';

test('private file accepts restricted permissions and rejects broad access', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scrm-acl-test-'));
  const file = join(dir, 'fixture.env');
  try {
    writeFileSync(file, 'FIXTURE=not-a-secret\n', { mode: 0o600 });
    if (process.platform === 'win32') {
      execFileSync('icacls.exe', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], { stdio: 'pipe' });
    }
    assert.doesNotThrow(() => assertPrivateFile(file, 'PRIVATE_REQUIRED'));
    if (process.platform === 'win32') {
      execFileSync('icacls.exe', [file, '/grant', '*S-1-1-0:R'], { stdio: 'pipe' });
    } else {
      execFileSync('chmod', ['644', file]);
    }
    assert.throws(() => assertPrivateFile(file, 'PRIVATE_REQUIRED'), /PRIVATE_REQUIRED/);
    assert.throws(() => assertPrivateFile(dir, 'PRIVATE_REQUIRED'), /PRIVATE_REQUIRED/);
    assert.throws(() => assertPrivateFile(join(dir, 'missing'), 'PRIVATE_REQUIRED'), /PRIVATE_REQUIRED/);
  } finally {
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
});
