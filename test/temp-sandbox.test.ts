import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TempSandbox } from '../src/security/temp-sandbox.ts';

describe('TempSandbox (filesystem isolation & safe cleanup)', () => {
  let rootDir = '';

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'mei-sandbox-test-'));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('creates isolated session dir and cleans up automatically even on error', async () => {
    const sandbox = new TempSandbox(join(rootDir, 'tmp'));
    let createdDir = '';

    await assert.rejects(async () => {
      await sandbox.withSession(async (session) => {
        createdDir = session.dir;
        const f = session.filePath('mp4');
        writeFileSync(f, 'test');
        assert.equal(existsSync(f), true);
        throw new Error('simulated failure');
      });
    });

    assert.equal(existsSync(createdDir), false);
  });

  it('blocks path traversal and symlink escapes outside sandbox root', () => {
    const sandbox = new TempSandbox(join(rootDir, 'tmp'));
    const outsideDir = join(rootDir, 'outside');
    mkdirSync(outsideDir);
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'top-secret');

    assert.throws(() => sandbox.assertContainedPath(outsideFile), /escapes sandbox root/);
    assert.throws(() => sandbox.assertContainedPath(join(sandbox.getRoot(), '..', 'outside', 'secret.txt')));

    const linkPath = join(sandbox.getRoot(), 'evil-link');
    symlinkSync(outsideFile, linkPath);
    assert.throws(() => sandbox.assertContainedPath(linkPath), /escapes sandbox root/);
  });

  it('does not sweep directories without a valid ownership marker', () => {
    const sandbox = new TempSandbox(join(rootDir, 'tmp'));
    const foreignDir = join(sandbox.getRoot(), 'not-owned-by-mei');
    mkdirSync(foreignDir);
    writeFileSync(join(foreignDir, 'keep.txt'), 'keep');

    const orphan = sandbox.createSession();
    assert.equal(existsSync(orphan.dir), true);

    const removed = sandbox.sweepOrphans();
    assert.equal(removed, 1);
    assert.equal(existsSync(orphan.dir), false);
    assert.equal(existsSync(foreignDir), true);
  });
});
