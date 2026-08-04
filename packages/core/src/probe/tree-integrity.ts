import { lstat, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Tree integrity fingerprints — the cheap leak detector that replaces the ~20×
 * control fan-out under `--controls hash-sweep` (design option (d)).
 *
 * The shipped `full` mode proves "after this mutation probe ran and claims to
 * have cleaned up, every other feature's baseline still passes in that same
 * tree" by RE-EXECUTING every other feature's baselines — B×(1+M) executions
 * (workspace 40×(1+31) = 1,280; bun-base 58×(1+41) = 2,436). A fingerprint
 * comparison buys the leak half of that promise at ~one tree walk, and buys it
 * STRICTLY STRONGER: re-running checks only catches differences some checker
 * happens to look at, a fingerprint catches every difference in the tuple.
 *
 * The tuple is `(path, kind, size, mtime, content hash)`. **mtime is
 * deliberately part of it**: treefmt-class checks are mtime-sensitive (they trip
 * on `--fail-on-change` when only the timestamp moved), so a byte-exact-only
 * fingerprint would call such a leak clean. Directories and symlinks are
 * fingerprinted too, so an added empty directory or a retargeted link is a
 * difference rather than an invisible change.
 *
 * Two comparisons make up one guard: a fingerprint taken BEFORE the mutation
 * probe runs (after `setup.post`, so whatever setup legitimately leaves behind is
 * part of the reference) and one taken after. The guard asks "did this probe
 * change the tree?", never "is the tree pristine?" — a sandbox that setup left
 * legitimately dirty still yields a clean guard.
 */

export type TreeEntryKind = 'file' | 'directory' | 'symlink';

/** One path's fingerprint tuple. `contentHash` is '' for directories. */
export type TreeEntryFingerprint = {
  kind: TreeEntryKind;
  size: number;
  /** Epoch milliseconds. Part of the identity on purpose — see the module note. */
  mtimeMs: number;
  /** sha256 of the file bytes, or of the symlink target text. */
  contentHash: string;
};

export type TreeIntegrity = {
  /**
   * `git status --porcelain` lines (sorted), or `undefined` when the tree is not
   * a Git worktree (the `fs` snapshot strategy). Compared BEFORE/AFTER like every
   * other part of the fingerprint, so a status line that was already there when
   * the mutation started is not mistaken for the mutation's own leak.
   */
  status?: string[];
  /**
   * Ignored roots that were EXCLUDED from the walk (dependency and cache trees
   * that `setup.pre` materialized). Recorded so a report can state the guard's
   * real coverage instead of implying it hashed everything.
   */
  skippedIgnoredRoots: string[];
  entries: Map<string, TreeEntryFingerprint>;
  /** One digest over every entry tuple plus the status lines. */
  digest: string;
};

export type TreeIntegrityFieldChange = 'kind' | 'size' | 'mtime' | 'content';

export type TreeIntegrityDiff = {
  /** True when nothing in the fingerprint moved: the arm keeps its verdict. */
  clean: boolean;
  added: string[];
  removed: string[];
  modified: Array<{ path: string; fields: TreeIntegrityFieldChange[] }>;
  /** `git status --porcelain` lines that appeared / disappeared. */
  statusAdded: string[];
  statusRemoved: string[];
};

/**
 * Fingerprint `root`.
 *
 * `.git` is never walked: Git's own metadata churns for reasons that are not
 * repository content (a `git status` refreshes the index, packing rewrites
 * objects), and `git status --porcelain` already reports every content-level
 * difference `.git` would have implied.
 *
 * Ignored paths: pass the FIRST capture's `skippedIgnoredRoots` back in as
 * `ignoredRoots` for the second capture, so both walks cover exactly the same
 * paths. A path the MUTATION newly created is then always fingerprinted even
 * when an ignore rule matches it — only roots that were already ignored when the
 * guard started are skipped.
 */
export async function captureTreeIntegrity(
  root: string,
  options?: { ignoredRoots?: string[] },
): Promise<TreeIntegrity> {
  const status = await gitStatusPorcelain(root);
  const skippedIgnoredRoots = options?.ignoredRoots ?? (status === undefined ? [] : await gitIgnoredRoots(root));
  const skipped = new Set(skippedIgnoredRoots);
  const entries = new Map<string, TreeEntryFingerprint>();
  await walk(root, '', skipped, entries);
  return { ...(status ? { status } : {}), skippedIgnoredRoots, entries, digest: digestOf(entries, status) };
}

/** What moved between two fingerprints of the same tree. */
export function diffTreeIntegrity(before: TreeIntegrity, after: TreeIntegrity): TreeIntegrityDiff {
  const added = [...after.entries.keys()].filter(path => !before.entries.has(path)).sort();
  const removed = [...before.entries.keys()].filter(path => !after.entries.has(path)).sort();
  const modified: TreeIntegrityDiff['modified'] = [];
  for (const [path, beforeEntry] of before.entries) {
    const afterEntry = after.entries.get(path);
    if (!afterEntry) {
      continue;
    }
    const fields: TreeIntegrityFieldChange[] = [];
    if (beforeEntry.kind !== afterEntry.kind) {
      fields.push('kind');
    }
    if (beforeEntry.size !== afterEntry.size) {
      fields.push('size');
    }
    if (beforeEntry.mtimeMs !== afterEntry.mtimeMs) {
      fields.push('mtime');
    }
    if (beforeEntry.contentHash !== afterEntry.contentHash) {
      fields.push('content');
    }
    if (fields.length > 0) {
      modified.push({ path, fields });
    }
  }
  modified.sort((left, right) => left.path.localeCompare(right.path));
  const beforeStatus = new Set(before.status ?? []);
  const afterStatus = new Set(after.status ?? []);
  const statusAdded = [...afterStatus].filter(line => !beforeStatus.has(line)).sort();
  const statusRemoved = [...beforeStatus].filter(line => !afterStatus.has(line)).sort();
  return {
    clean:
      added.length === 0 &&
      removed.length === 0 &&
      modified.length === 0 &&
      statusAdded.length === 0 &&
      statusRemoved.length === 0,
    added,
    removed,
    modified,
    statusAdded,
    statusRemoved,
  };
}

/**
 * One-line, bounded rendering of a dirty guard — this is what lands in the arm's
 * recorded reason, so it names paths and the fields that moved (`mtime` alone is
 * a real and common leak) rather than only saying "the tree changed".
 */
export function formatTreeIntegrityDiff(diff: TreeIntegrityDiff, limit = 8): string {
  const parts: string[] = [];
  if (diff.added.length > 0) {
    parts.push(`added ${listing(diff.added, limit)}`);
  }
  if (diff.removed.length > 0) {
    parts.push(`removed ${listing(diff.removed, limit)}`);
  }
  if (diff.modified.length > 0) {
    parts.push(
      `changed ${listing(
        diff.modified.map(entry => `${entry.path} (${entry.fields.join('+')})`),
        limit,
      )}`,
    );
  }
  if (diff.statusAdded.length > 0) {
    parts.push(`git status gained ${listing(diff.statusAdded, limit)}`);
  }
  if (diff.statusRemoved.length > 0) {
    parts.push(`git status lost ${listing(diff.statusRemoved, limit)}`);
  }
  return parts.length > 0 ? parts.join('; ') : 'no fingerprint difference';
}

function listing(values: string[], limit: number): string {
  const shown = values.slice(0, limit).join(', ');
  return values.length > limit ? `${shown} (+${values.length - limit} more)` : shown;
}

async function walk(
  root: string,
  relativeDirectory: string,
  skipped: Set<string>,
  entries: Map<string, TreeEntryFingerprint>,
): Promise<void> {
  const directory = relativeDirectory ? join(root, relativeDirectory) : root;
  for (const name of await readdir(directory)) {
    if (!relativeDirectory && name === '.git') {
      continue;
    }
    const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name;
    if (skipped.has(relativePath)) {
      continue;
    }
    const absolute = join(directory, name);
    // A path can legitimately vanish between the listing and the stat: a probe's
    // own background child can still be tearing down. Treat the vanish as absence
    // — the OTHER capture will disagree about it, which is exactly a dirty tree.
    const stat = await lstat(absolute).catch(error => {
      if (isVanished(error)) {
        return undefined;
      }
      throw error;
    });
    if (!stat) {
      continue;
    }
    if (stat.isDirectory()) {
      entries.set(relativePath, { kind: 'directory', size: 0, mtimeMs: stat.mtimeMs, contentHash: '' });
      await walk(root, relativePath, skipped, entries);
      continue;
    }
    if (stat.isSymbolicLink()) {
      const target = await readlink(absolute).catch(error => {
        if (isVanished(error)) {
          return undefined;
        }
        throw error;
      });
      if (target === undefined) {
        continue;
      }
      entries.set(relativePath, {
        kind: 'symlink',
        size: target.length,
        mtimeMs: stat.mtimeMs,
        contentHash: sha256Text(target),
      });
      continue;
    }
    const bytes = await Bun.file(absolute)
      .arrayBuffer()
      .catch(error => {
        if (isVanished(error)) {
          return undefined;
        }
        throw error;
      });
    if (bytes === undefined) {
      continue;
    }
    entries.set(relativePath, {
      kind: 'file',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      contentHash: sha256Bytes(new Uint8Array(bytes)),
    });
  }
}

function digestOf(entries: Map<string, TreeEntryFingerprint>, status: string[] | undefined): string {
  const hasher = new Bun.CryptoHasher('sha256');
  for (const path of [...entries.keys()].sort()) {
    const entry = entries.get(path) as TreeEntryFingerprint;
    hasher.update(`${path} ${entry.kind} ${entry.size} ${entry.mtimeMs} ${entry.contentHash}\n`);
  }
  hasher.update(' status ');
  for (const line of status ?? []) {
    hasher.update(`${line}\n`);
  }
  return hasher.digest('hex');
}

function sha256Bytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
}

function sha256Text(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

/**
 * `git status --porcelain` for the sandbox, or `undefined` when `root` is not a
 * Git worktree (the `fs` snapshot strategy — the walk alone is the fingerprint
 * there). `-uall` lists untracked files individually rather than collapsing a
 * directory, so a leaked file inside an existing untracked directory shows up.
 * The Git environment is neutralised exactly as the snapshot freeze neutralises
 * it, so no inherited config, attributes file, or `GIT_*` variable can make the
 * same tree report differently between the two captures.
 */
async function gitStatusPorcelain(root: string): Promise<string[] | undefined> {
  const result = await runGit(root, ['status', '--porcelain', '-z', '-uall']);
  if (result === undefined) {
    return undefined;
  }
  return result.split('\0').filter(Boolean).sort();
}

async function gitIgnoredRoots(root: string): Promise<string[]> {
  const result = await runGit(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
  return (result ?? '')
    .split('\0')
    .filter(Boolean)
    .map(path => (path.endsWith('/') ? path.slice(0, -1) : path))
    .sort();
}

/** Run git in `root`; `undefined` when git is unusable or the path is no worktree. */
async function runGit(root: string, cliArgs: string[]): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(['git', ...cliArgs], {
      cwd: root,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter((entry): entry is [string, string] => {
            const [key, value] = entry;
            return value !== undefined && !key.startsWith('GIT_');
          }),
        ),
        GIT_ATTR_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_OPTIONAL_LOCKS: '0',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return exitCode === 0 ? stdout : undefined;
  } catch {
    return undefined;
  }
}

function isVanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ESTALE';
}
