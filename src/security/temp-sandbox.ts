import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { SecurityError } from '../utils/errors.ts';

const OWNER_MARKER_FILE = '.mei-sandbox-owner';
const OWNER_MARKER_VALUE = 'mei-bot-temp-sandbox-v1';

export interface SandboxSession {
  readonly dir: string;
  readonly id: string;
  filePath(ext: string): string;
  cleanup(): void;
}

/**
 * Isolated per-job temporary workspace under an allowlisted temp root.
 * Enforces symlink-resolved containment, minimum depth >= 1 below root,
 * and ownership marker verification before any destructive removal.
 */
export class TempSandbox {
  private readonly rootReal: string;

  constructor(tempRoot: string) {
    const resolved = resolve(tempRoot);
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
    this.rootReal = realpathSync(resolved);
  }

  getRoot(): string {
    return this.rootReal;
  }

  createSession(): SandboxSession {
    const id = randomUUID();
    const sessionDir = join(this.rootReal, id);
    mkdirSync(sessionDir, { mode: 0o700 });
    writeFileSync(join(sessionDir, OWNER_MARKER_FILE), OWNER_MARKER_VALUE, { mode: 0o600 });

    const realSessionDir = this.assertContainedSubdir(sessionDir);

    return {
      id,
      dir: realSessionDir,
      filePath: (ext: string): string => {
        const cleanExt = ext.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
        if (!cleanExt || cleanExt.length > 10) {
          throw new SecurityError('INVALID_TEMP_EXT', `Rejected unsafe file extension: ${ext}`);
        }
        return join(realSessionDir, `${randomUUID()}.${cleanExt}`);
      },
      cleanup: (): void => {
        this.safeRemoveSessionDir(realSessionDir);
      },
    };
  }

  async withSession<T>(fn: (session: SandboxSession) => Promise<T>): Promise<T> {
    const session = this.createSession();
    try {
      return await fn(session);
    } finally {
      session.cleanup();
    }
  }

  /**
   * Sweeps orphaned sandbox directories left by an unexpected crash.
   * Only removes directories that pass containment + ownership marker verification.
   */
  sweepOrphans(): number {
    let removed = 0;
    for (const entry of readdirSync(this.rootReal, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }
      const candidate = join(this.rootReal, entry.name);
      try {
        this.safeRemoveSessionDir(candidate);
        removed += 1;
      } catch {
        // Ignore non-owned directories instead of deleting blindly
      }
    }
    return removed;
  }

  assertContainedPath(targetPath: string): string {
    const resolved = resolve(targetPath);
    const realTarget = existsSync(resolved) ? realpathSync(resolved) : resolved;
    const rel = relative(this.rootReal, realTarget);

    if (!rel || rel === '.' || rel.startsWith('..') || rel.includes(`${sep}..${sep}`)) {
      throw new SecurityError(
        'SANDBOX_ESCAPE',
        `Path "${targetPath}" escapes sandbox root "${this.rootReal}"`,
      );
    }
    return realTarget;
  }

  private assertContainedSubdir(targetDir: string): string {
    const stat = lstatSync(targetDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SecurityError('SANDBOX_SYMLINK', `Refusing non-directory or symlink: ${targetDir}`);
    }
    return this.assertContainedPath(targetDir);
  }

  private safeRemoveSessionDir(targetDir: string): void {
    if (!existsSync(targetDir)) {
      return;
    }

    const verifiedDir = this.assertContainedSubdir(targetDir);
    const markerPath = join(verifiedDir, OWNER_MARKER_FILE);

    if (!existsSync(markerPath)) {
      throw new SecurityError('SANDBOX_NO_OWNER', `Missing ownership marker in ${verifiedDir}`);
    }

    const markerStat = lstatSync(markerPath);
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      throw new SecurityError('SANDBOX_BAD_MARKER', `Invalid marker type in ${verifiedDir}`);
    }

    const markerContent = readFileSync(markerPath, 'utf8').trim();
    if (markerContent !== OWNER_MARKER_VALUE) {
      throw new SecurityError('SANDBOX_MARKER_MISMATCH', `Ownership marker mismatch in ${verifiedDir}`);
    }

    rmSync(verifiedDir, { recursive: true, force: true });
  }
}
