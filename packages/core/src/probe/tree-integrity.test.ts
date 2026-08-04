import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTreeIntegrity, diffTreeIntegrity, formatTreeIntegrityDiff } from './tree-integrity';

// The hash guard is the whole validity argument for `--controls hash-sweep`: if a
// fingerprint can call a leaked tree clean, the mode silently converts leaks into
// green arms. These tests pin each way a tree can move — including the two the
// naive "hash the file contents" version gets wrong (mtime-only writes, and paths
// that an ignore rule started matching only after the mutation created them).

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cyanprint-tree-integrity-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function git(...cliArgs: string[]): Promise<void> {
  const proc = Bun.spawn(['git', ...cliArgs], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`git ${cliArgs.join(' ')} failed: ${stderr}`);
  }
}

async function initRepo(): Promise<void> {
  await git('init', '-q');
  await git('config', 'user.email', 'test@localhost');
  await git('config', 'user.name', 'test');
  await git('config', 'commit.gpgsign', 'false');
  await git('add', '-A');
  await git('commit', '-q', '--allow-empty', '-m', 'base');
}

describe('tree fingerprints detect every way a probe can fail to revert', () => {
  test('an untouched tree is clean — the arm keeps its verdict and controls are skipped', async () => {
    // Arrange
    await writeFile(join(root, 'app.txt'), 'healthy\n', 'utf8');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/main.ts'), 'export const x = 1;\n', 'utf8');

    // Act
    const before = await captureTreeIntegrity(root);
    const after = await captureTreeIntegrity(root, { ignoredRoots: before.skippedIgnoredRoots });

    // Assert
    expect(after.digest).toBe(before.digest);
    expect(diffTreeIntegrity(before, after).clean).toBe(true);
  });

  test('an mtime-only write is DIRTY — the treefmt-class leak a content-only hash calls clean', async () => {
    // Arrange: rewrite the file with byte-identical content, then push its mtime
    // forward. Size and content hash are unchanged, so only the timestamp moved —
    // exactly what trips `treefmt --fail-on-change` on a sibling feature.
    const file = join(root, 'app.txt');
    await writeFile(file, 'healthy\n', 'utf8');
    const before = await captureTreeIntegrity(root);
    await writeFile(file, 'healthy\n', 'utf8');
    const moved = new Date(Date.now() + 5_000);
    await utimes(file, moved, moved);

    // Act
    const after = await captureTreeIntegrity(root, { ignoredRoots: before.skippedIgnoredRoots });
    const diff = diffTreeIntegrity(before, after);

    // Assert
    expect(after.digest).not.toBe(before.digest);
    expect(diff.clean).toBe(false);
    expect(diff.modified).toEqual([{ path: 'app.txt', fields: ['mtime'] }]);
    // Nothing else moved: no bytes changed, so a checker-based control pass would
    // have had to notice the timestamp alone to catch this.
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(formatTreeIntegrityDiff(diff)).toBe('changed app.txt (mtime)');
  });

  test('a content change reports size+content, not just "something moved"', async () => {
    // Arrange
    const file = join(root, 'app.txt');
    await writeFile(file, 'healthy\n', 'utf8');
    const before = await captureTreeIntegrity(root);
    await writeFile(file, 'sabotaged for a while\n', 'utf8');

    // Act
    const diff = diffTreeIntegrity(before, await captureTreeIntegrity(root, { ignoredRoots: [] }));

    // Assert
    expect(diff.clean).toBe(false);
    const [modified] = diff.modified;
    expect(modified?.path).toBe('app.txt');
    expect(modified?.fields).toContain('size');
    expect(modified?.fields).toContain('content');
  });

  test('leaked and deleted paths, including empty directories and symlinks, are differences', async () => {
    // Arrange
    await writeFile(join(root, 'keep.txt'), 'keep\n', 'utf8');
    await writeFile(join(root, 'doomed.txt'), 'doomed\n', 'utf8');
    const before = await captureTreeIntegrity(root);
    await writeFile(join(root, 'leaked.tmp'), 'left behind\n', 'utf8');
    await mkdir(join(root, 'empty-leak'), { recursive: true });
    await symlink('keep.txt', join(root, 'link'));
    await rm(join(root, 'doomed.txt'));

    // Act
    const diff = diffTreeIntegrity(before, await captureTreeIntegrity(root, { ignoredRoots: [] }));

    // Assert
    expect(diff.clean).toBe(false);
    expect(diff.added.sort()).toEqual(['empty-leak', 'leaked.tmp', 'link']);
    expect(diff.removed).toEqual(['doomed.txt']);
  });

  test('a retargeted symlink is a difference even though its own bytes never change', async () => {
    // Arrange
    await writeFile(join(root, 'a.txt'), 'a\n', 'utf8');
    await writeFile(join(root, 'b.txt'), 'b\n', 'utf8');
    await symlink('a.txt', join(root, 'link'));
    const before = await captureTreeIntegrity(root);
    await rm(join(root, 'link'));
    await symlink('b.txt', join(root, 'link'));

    // Act
    const diff = diffTreeIntegrity(before, await captureTreeIntegrity(root, { ignoredRoots: [] }));

    // Assert
    expect(diff.clean).toBe(false);
    expect(diff.modified.map(entry => entry.path)).toContain('link');
    expect(diff.modified.find(entry => entry.path === 'link')?.fields).toContain('content');
  });

  test('`.git` is never fingerprinted: git`s own metadata churn is not a leak', async () => {
    // Arrange
    await writeFile(join(root, 'app.txt'), 'healthy\n', 'utf8');
    await initRepo();

    // Act: a second `git status`-class operation rewrites `.git/index`.
    const before = await captureTreeIntegrity(root);
    await git('status', '--porcelain');
    await git('gc', '-q', '--prune=now');
    const after = await captureTreeIntegrity(root, { ignoredRoots: before.skippedIgnoredRoots });

    // Assert
    expect([...before.entries.keys()].some(path => path === '.git' || path.startsWith('.git/'))).toBe(false);
    expect(after.digest).toBe(before.digest);
  });
});

describe('ignored-path handling matches the sandbox`s own gitIgnoredPaths semantics', () => {
  test('roots already ignored when the guard started are skipped — dependency churn is not a leak', async () => {
    // Arrange: `node_modules/` is exactly the shape `setup.pre` materializes and
    // that a sibling checker legitimately writes into during a run. Walking it would
    // make almost every arm dirty and hand the fan-out straight back.
    await writeFile(join(root, '.gitignore'), 'node_modules/\n.cache\n', 'utf8');
    await mkdir(join(root, 'node_modules/pkg'), { recursive: true });
    await writeFile(join(root, 'node_modules/pkg/index.js'), 'module.exports = 1;\n', 'utf8');
    await writeFile(join(root, 'app.txt'), 'healthy\n', 'utf8');
    await initRepo();

    // Act
    const before = await captureTreeIntegrity(root);
    await writeFile(join(root, 'node_modules/pkg/index.js'), 'module.exports = 2;\n', 'utf8');
    await writeFile(join(root, 'node_modules/pkg/extra.js'), 'new cache entry\n', 'utf8');
    const after = await captureTreeIntegrity(root, { ignoredRoots: before.skippedIgnoredRoots });

    // Assert
    expect(before.skippedIgnoredRoots).toContain('node_modules');
    expect([...before.entries.keys()].some(path => path.startsWith('node_modules'))).toBe(false);
    expect(diffTreeIntegrity(before, after).clean).toBe(true);
  });

  test('a path the MUTATION creates is fingerprinted even when an ignore rule matches it', async () => {
    // Arrange: `.cache` is ignored by the rule but does NOT exist yet, so it is not
    // in the skip set. A probe that leaks into it must still be caught — otherwise
    // "just write your leak somewhere ignored" defeats the whole guard.
    await writeFile(join(root, '.gitignore'), 'node_modules/\n.cache\n', 'utf8');
    await writeFile(join(root, 'app.txt'), 'healthy\n', 'utf8');
    await initRepo();
    const before = await captureTreeIntegrity(root);
    expect(before.skippedIgnoredRoots).not.toContain('.cache');

    // Act
    await writeFile(join(root, '.cache'), 'leaked by the mutation\n', 'utf8');
    const diff = diffTreeIntegrity(
      before,
      await captureTreeIntegrity(root, { ignoredRoots: before.skippedIgnoredRoots }),
    );

    // Assert
    expect(diff.clean).toBe(false);
    expect(diff.added).toEqual(['.cache']);
  });

  test('git status differences are compared before/after, so a pre-existing dirty tree stays clean', async () => {
    // Arrange: setup.post legitimately leaves the sandbox dirty. The guard asks
    // "did THIS probe change the tree?", never "is the tree pristine?".
    await writeFile(join(root, 'app.txt'), 'healthy\n', 'utf8');
    await initRepo();
    await writeFile(join(root, 'app.txt'), 'changed by setup.post\n', 'utf8');
    await writeFile(join(root, 'generated.txt'), 'by setup.post\n', 'utf8');

    // Act
    const before = await captureTreeIntegrity(root);
    const after = await captureTreeIntegrity(root, { ignoredRoots: before.skippedIgnoredRoots });

    // Assert
    expect(before.status).toEqual(expect.arrayContaining([expect.stringContaining('app.txt')]));
    expect(diffTreeIntegrity(before, after).clean).toBe(true);
  });

  test('a non-git tree (fs snapshot strategy) still fingerprints, with no status component', async () => {
    // Arrange
    await writeFile(join(root, 'app.txt'), 'healthy\n', 'utf8');

    // Act
    const before = await captureTreeIntegrity(root);
    await writeFile(join(root, 'leak.txt'), 'left behind\n', 'utf8');
    const diff = diffTreeIntegrity(before, await captureTreeIntegrity(root, { ignoredRoots: [] }));

    // Assert
    expect(before.status).toBeUndefined();
    expect(before.skippedIgnoredRoots).toEqual([]);
    expect(diff.added).toEqual(['leak.txt']);
  });
});
