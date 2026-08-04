import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeProbeMatrix, type ProbeExecutionSpan } from './executor';
import { probeKey, type ResolvedFeatureProbes } from './matrix';
import { resolveProbesFromSource } from './resolve';

/**
 * `--controls hash-sweep` (option (d)+(b′)) and `--controls sweep-only` (option (b)).
 *
 * The shipped `full` mode re-executes every OTHER feature's baselines after every
 * mutation: B×(1+M) executions (workspace 40×(1+31) = 1,280; bun-base
 * 58×(1+41) = 2,436). Both new modes cost 2B+M — workspace 111, bun-base 157 —
 * differing in what they claim: `hash-sweep` proves each mutation reverted itself
 * byte- and mtime-exact (and falls back to the full pass when it did not), while
 * `sweep-only` makes no cleanup claim at all.
 *
 * What these tests have to hold down, in order of how badly each would hurt:
 *  1. a clean fingerprint really does skip the controls (otherwise no saving);
 *  2. a dirty fingerprint really does fall back to the shipped control pass
 *     (otherwise the mode weakens the promise for the one suspicious case);
 *  3. an mtime-only leak counts as dirty (the treefmt caveat — a content-only hash
 *     would call it clean);
 *  4. a red end sweep marks the LEDGER untrusted and touches NO arm's verdict, in
 *     both new modes;
 *  5. `sweep-only` skips the controls even for a mutation that leaves its sabotage
 *     applied — the shape of every real diene corpus mutation, and the reason
 *     `hash-sweep` alone saves nothing there;
 *  6. the default mode is untouched — same verdicts, same executions, no
 *     fingerprint taken, no sweep run.
 *
 * As in `executor.test.ts`, probes execute in isolated child processes, so each
 * definition is written to a real `probes/<name>.ts` and resolved through
 * explicit-source mode: the probe bodies are TS source strings that may reference
 * only their arguments and globals.
 */

/** Per-test budget: these drive whole matrices in real subprocesses. */
const T = 300_000;

let workRoot: string;
let repo: string;
let probesRoot: string;
let probesDir: string;

beforeAll(async () => {
  workRoot = await mkdtemp(join(tmpdir(), 'cyanprint-controls-mode-test-'));
  repo = join(workRoot, 'repo');
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, 'app.txt'), 'healthy\n', 'utf8');
  await writeFile(join(repo, 'style.txt'), 'formatted\n', 'utf8');
  probesRoot = join(workRoot, 'probe-source');
  probesDir = join(probesRoot, 'probes');
  await mkdir(probesDir, { recursive: true });
});

afterAll(async () => {
  await rm(workRoot, { recursive: true, force: true });
});

async function inlineFeature(name: string, probesArraySource: string): Promise<ResolvedFeatureProbes> {
  await writeFile(
    join(probesDir, `${name}.ts`),
    `export default { contractVersion: 1, probes: ${probesArraySource} };\n`,
    'utf8',
  );
  const [resolved] = await resolveProbesFromSource({
    sourceDir: probesRoot,
    features: [{ template: 'local/tpl', name }],
  });
  if (!resolved) {
    throw new Error(`failed to resolve inline feature ${name}`);
  }
  return resolved;
}

function verdictOf(execution: Awaited<ReturnType<typeof executeProbeMatrix>>, name: string, probe: string) {
  return execution.verdicts.get(probeKey({ template: 'local/tpl', name }, probe));
}

function reasonOf(execution: Awaited<ReturnType<typeof executeProbeMatrix>>, name: string, probe: string) {
  return execution.reasons.get(probeKey({ template: 'local/tpl', name }, probe));
}

function roleCounts(spans: ProbeExecutionSpan[]): Record<ProbeExecutionSpan['role'], number> {
  const counts: Record<ProbeExecutionSpan['role'], number> = { baseline: 0, mutation: 0, control: 0, sweep: 0 };
  for (const span of spans) {
    counts[span.role] += 1;
  }
  return counts;
}

/** A baseline that just proves the healthy file is where it should be. */
const READS_APP = (description: string) =>
  `{ name: 'reads-app', description: '${description}', kind: 'baseline',
     run: async (repo) => { const body = await repo.read('app.txt'); if (!body.includes('healthy')) { throw new Error('app.txt is not healthy'); } } }`;

describe('a clean fingerprint validates the arm on its own (option d)', () => {
  test(
    'a mutation that leaves the tree byte- and mtime-identical skips every control',
    async () => {
      // Arrange: three features, so the mutation carries TWO controls under `full`.
      // The mutation asserts nothing about the tree and touches nothing, so its
      // fingerprint must come back identical and those two controls must not run.
      const features = await Promise.all([
        inlineFeature(
          'clean-a',
          `[${READS_APP('App file is healthy.')},
          { name: 'reverts-cleanly', description: 'Sabotages nothing and leaves the tree exactly as it found it.', kind: 'mutation',
            run: async () => {} }]`,
        ),
        inlineFeature('clean-b', `[${READS_APP('App file is healthy for b.')}]`),
        inlineFeature('clean-c', `[${READS_APP('App file is healthy for c.')}]`),
      ]);

      // Act
      const execution = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'hash-sweep', sandboxRoot: join(workRoot, 'clean') },
      });

      // Assert
      expect(verdictOf(execution, 'clean-a', 'reverts-cleanly')).toBe('caught');
      expect(roleCounts(execution.spans).control).toBe(0);
      expect(execution.controls.mode).toBe('hash-sweep');
      expect(execution.controls.ledger).toBe('trusted');
      expect(execution.controls.hashGuards).toHaveLength(1);
      expect(execution.controls.hashGuards[0]).toMatchObject({
        tree: 'clean',
        mutation: { feature: 'local/tpl#clean-a', probe: 'reverts-cleanly' },
      });
      // (b′) still bought venue health at the end, once, for the whole matrix.
      expect(execution.controls.endSweep).toMatchObject({ ran: true, failures: [] });
      expect(roleCounts(execution.spans).sweep).toBe(3);
    },
    T,
  );
});

describe('a dirty fingerprint falls back to the shipped control pass', () => {
  test(
    'a leaked file runs the controls and the red control still lands the arm on broken',
    async () => {
      // Arrange: the historical F1 class — a mutation whose cleanup is incomplete and
      // which trips a SIBLING feature's checker through the file it left behind. The
      // fallback must reproduce `full` mode's verdict exactly for this case.
      const features = await Promise.all([
        inlineFeature(
          'leak-a',
          `[${READS_APP('App file is healthy.')},
          { name: 'leaks-a-file', description: 'Sabotages the app file and forgets to remove its scratch artifact.', kind: 'mutation',
            run: async (repo) => { await repo.write('leaked.tmp', 'left behind\\n'); } }]`,
        ),
        inlineFeature(
          'leak-b',
          `[{ name: 'refuses-scratch-files', description: 'Repository carries no leftover scratch artifacts.', kind: 'baseline',
            run: async (repo) => { const found = await repo.glob('leaked.tmp'); if (found.length > 0) { throw new Error('scratch artifact present: ' + found.join(',')); } } }]`,
        ),
      ]);

      // Act
      const execution = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'hash-sweep', sandboxRoot: join(workRoot, 'dirty') },
      });

      // Assert
      const guard = execution.controls.hashGuards[0];
      expect(guard?.tree).toBe('dirty');
      expect(guard?.difference).toContain('leaked.tmp');
      // The controls DID run — the fallback is a real control pass, not a stamp.
      expect(roleCounts(execution.spans).control).toBe(1);
      expect(verdictOf(execution, 'leak-a', 'leaks-a-file')).toBe('broken');
      expect(reasonOf(execution, 'leak-a', 'leaks-a-file')).toMatchObject({
        category: 'control_failed',
        message: expect.stringContaining('scratch artifact present'),
      });
    },
    T,
  );

  test(
    'an mtime-only leak is dirty — the treefmt caveat a content-only hash misses',
    async () => {
      // Arrange: the mutation rewrites nothing; it only moves a timestamp. Every
      // checker in the corpus that reads bytes still passes, so the control pass says
      // "clean" — but `treefmt --fail-on-change` and its class trip on exactly this.
      // The guard must flag it, and (because the controls then pass) the arm must keep
      // its verdict rather than being reddened by the guard itself.
      const features = await Promise.all([
        inlineFeature(
          'mtime-a',
          `[${READS_APP('App file is healthy.')},
          { name: 'moves-an-mtime', description: 'Leaves the bytes alone but pushes a tracked file timestamp forward.', kind: 'mutation',
            run: async (repo) => { const result = await repo.exec('touch -m -t 203001010000 style.txt'); if (result.exitCode !== 0) { throw new Error('touch failed: ' + result.stderr); } } }]`,
        ),
        inlineFeature(
          'mtime-b',
          `[{ name: 'style-is-formatted', description: 'Style file content is formatted.', kind: 'baseline',
            run: async (repo) => { const body = await repo.read('style.txt'); if (!body.includes('formatted')) { throw new Error('style.txt is not formatted'); } } }]`,
        ),
      ]);

      // Act
      const execution = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'hash-sweep', sandboxRoot: join(workRoot, 'mtime') },
      });

      // Assert
      const guard = execution.controls.hashGuards[0];
      expect(guard?.tree).toBe('dirty');
      expect(guard?.difference).toContain('style.txt');
      expect(guard?.difference).toContain('mtime');
      // The content-reading control passed, so the arm keeps the verdict it earned.
      expect(roleCounts(execution.spans).control).toBe(1);
      expect(verdictOf(execution, 'mtime-a', 'moves-an-mtime')).toBe('caught');
    },
    T,
  );
});

describe('the end-of-matrix baseline sweep marks the LEDGER untrusted (option b′)', () => {
  test(
    'venue rot during the matrix reds the sweep and leaves every arm verdict alone',
    async () => {
      // Arrange: the F2 class. The baseline is healthy at the start of the matrix and
      // sick at the end, because the "venue" (a marker OUTSIDE the sandbox, so the
      // tree fingerprint stays clean) degraded while the mutation ran. `parallelism: 1`
      // pins the order: baseline run, then the mutation run, then the sweep.
      const marker = join(workRoot, 'venue-rot.marker');
      await rm(marker, { force: true });
      const features = [
        await inlineFeature(
          'rot-a',
          `[{ name: 'venue-is-healthy', description: 'Venue prerequisites are present on this host.', kind: 'baseline',
            run: async () => { if (await Bun.file(${JSON.stringify(marker)}).exists()) { throw new Error('failed to connect to the docker API'); } } },
          { name: 'rots-the-venue', description: 'Sabotages the gate and degrades the host while it runs.', kind: 'mutation',
            run: async () => { await Bun.write(${JSON.stringify(marker)}, 'daemon gone\\n'); } }]`,
        ),
      ];

      // Act
      const execution = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'hash-sweep', parallelism: 1, sandboxRoot: join(workRoot, 'rot') },
      });

      // Assert — the ledger is untrusted…
      expect(execution.controls.ledger).toBe('untrusted');
      expect(execution.controls.untrustedReason).toContain('end-of-matrix baseline sweep failed');
      expect(execution.controls.untrustedReason).toContain('docker API');
      expect(execution.controls.endSweep).toMatchObject({
        ran: true,
        failures: [
          { feature: 'local/tpl#rot-a', probe: 'venue-is-healthy', reason: expect.stringContaining('docker API') },
        ],
      });
      // …and NO arm was reddened for it. The record says per-mutation attribution of a
      // red control was wrong 476 times out of 482, so the sweep must not invent one.
      expect(verdictOf(execution, 'rot-a', 'venue-is-healthy')).toBe('proven');
      expect(verdictOf(execution, 'rot-a', 'rots-the-venue')).toBe('caught');
      expect(execution.controls.hashGuards[0]?.tree).toBe('clean');
    },
    T,
  );
});

describe('`sweep-only` drops the per-mutation controls outright (option b)', () => {
  test(
    'a mutation that leaves its sabotage in the tree still skips every control',
    async () => {
      // Arrange: the shape of every real diene corpus mutation — it writes the
      // sabotage, asserts the gate reddened, and returns WITHOUT reverting. A
      // fingerprint guard has to call that dirty (it is), so `hash-sweep` falls back
      // and saves nothing; `sweep-only` is what actually cuts the executions.
      const features = await Promise.all([
        inlineFeature(
          'sweep-a',
          `[${READS_APP('App file is healthy.')},
          { name: 'leaves-its-sabotage', description: 'Sabotages its own style file and returns with the sabotage still applied.', kind: 'mutation',
            run: async (repo) => { await repo.write('style.txt', 'unformatted   \\n'); } }]`,
        ),
        inlineFeature('sweep-b', `[${READS_APP('App file is healthy for b.')}]`),
        inlineFeature('sweep-c', `[${READS_APP('App file is healthy for c.')}]`),
      ]);

      // Act: the same feature set under both non-default modes.
      const guarded = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'hash-sweep', sandboxRoot: join(workRoot, 'sweep-guarded') },
      });
      const sweepOnly = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'sweep-only', sandboxRoot: join(workRoot, 'sweep-only') },
      });

      // Assert — `hash-sweep` correctly calls the un-reverted sabotage dirty and pays
      // the full control pass, so it buys no executions on a corpus shaped like this.
      expect(guarded.controls.hashGuards[0]?.tree).toBe('dirty');
      expect(guarded.controls.hashGuards[0]?.difference).toContain('style.txt');
      expect(roleCounts(guarded.spans).control).toBe(2);
      // Both modes reach the same verdict here — the sabotage touched no sibling's
      // file, so the controls the guard fell back to all passed anyway.
      expect(verdictOf(guarded, 'sweep-a', 'leaves-its-sabotage')).toBe('caught');

      // …while `sweep-only` skips them without making any claim about the cleanup.
      expect(sweepOnly.controls.mode).toBe('sweep-only');
      expect(sweepOnly.controls.hashGuards).toEqual([]);
      expect(roleCounts(sweepOnly.spans)).toEqual({ baseline: 3, mutation: 1, control: 0, sweep: 3 });
      expect(sweepOnly.controls.endSweep).toMatchObject({ ran: true, failures: [] });
      expect(sweepOnly.controls.ledger).toBe('trusted');
      // The mutation is still judged on its OWN outcome — the mode changes what is
      // spent validating the arm, never the arm's verdict.
      expect(verdictOf(sweepOnly, 'sweep-a', 'leaves-its-sabotage')).toBe('caught');
      expect(verdictOf(sweepOnly, 'sweep-b', 'reads-app')).toBe('proven');
    },
    T,
  );

  test(
    '`sweep-only` still marks the ledger untrusted when the end sweep reds',
    async () => {
      // Arrange: option (b) gives up per-mutation attribution, so the end sweep is its
      // ONLY venue-health guard after the baseline run — it must not be optional.
      const marker = join(workRoot, 'sweep-only-rot.marker');
      await rm(marker, { force: true });
      const features = [
        await inlineFeature(
          'sweep-rot',
          `[{ name: 'venue-is-healthy', description: 'Venue prerequisites are present on this host.', kind: 'baseline',
            run: async () => { if (await Bun.file(${JSON.stringify(marker)}).exists()) { throw new Error('direnv: command not found'); } } },
          { name: 'rots-the-venue', description: 'Sabotages the gate and degrades the host while it runs.', kind: 'mutation',
            run: async () => { await Bun.write(${JSON.stringify(marker)}, 'tool gone\\n'); } }]`,
        ),
      ];

      // Act
      const execution = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'sweep-only', parallelism: 1, sandboxRoot: join(workRoot, 'sweep-only-rot') },
      });

      // Assert
      expect(execution.controls.ledger).toBe('untrusted');
      expect(execution.controls.untrustedReason).toContain('direnv: command not found');
      expect(verdictOf(execution, 'sweep-rot', 'venue-is-healthy')).toBe('proven');
      expect(verdictOf(execution, 'sweep-rot', 'rots-the-venue')).toBe('caught');
    },
    T,
  );
});

describe('the default mode is byte-for-byte the shipped behaviour', () => {
  test(
    'omitting `controls` runs the full fan-out: no fingerprint, no sweep, same verdicts',
    async () => {
      // Arrange: one shared feature set, run twice — once with the flag omitted
      // (exactly what every current caller does) and once in `hash-sweep`.
      const features = await Promise.all([
        inlineFeature(
          'reg-a',
          `[${READS_APP('App file is healthy.')},
          { name: 'reverts-cleanly', description: 'Sabotages nothing and leaves the tree exactly as it found it.', kind: 'mutation',
            run: async () => {} }]`,
        ),
        inlineFeature('reg-b', `[${READS_APP('App file is healthy for b.')}]`),
        inlineFeature('reg-c', `[${READS_APP('App file is healthy for c.')}]`),
      ]);

      // Act
      const shipped = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { sandboxRoot: join(workRoot, 'default') },
      });
      const explicitFull = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'full', sandboxRoot: join(workRoot, 'explicit-full') },
      });
      const cut = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'hash-sweep', sandboxRoot: join(workRoot, 'cut') },
      });
      const sweepOnly = await executeProbeMatrix({
        repoPath: repo,
        features,
        options: { controls: 'sweep-only', sandboxRoot: join(workRoot, 'cut-sweep-only') },
      });

      // Assert — the default mode took no fingerprint and ran no sweep at all.
      expect(shipped.controls).toEqual({ mode: 'full', ledger: 'trusted', hashGuards: [] });
      expect(explicitFull.controls).toEqual({ mode: 'full', ledger: 'trusted', hashGuards: [] });
      expect(shipped.runs.some(run => run.kind === 'sweep')).toBe(false);
      expect(shipped.runs).toHaveLength(2);

      // B=3 baselines, M=1 mutation, 2 controls for it.
      // full:       B + M×(1 + controls) = 3 + 1×(1+2) = 6 executions.
      // hash-sweep: B + M + B(sweep)     = 3 + 1 + 3   = 7 executions here; the cut
      //             only pays off as B grows — 1,280 → 111 on the workspace corpus.
      expect(roleCounts(shipped.spans)).toEqual({ baseline: 3, mutation: 1, control: 2, sweep: 0 });
      expect(roleCounts(explicitFull.spans)).toEqual({ baseline: 3, mutation: 1, control: 2, sweep: 0 });
      expect(roleCounts(cut.spans)).toEqual({ baseline: 3, mutation: 1, control: 0, sweep: 3 });
      expect(roleCounts(sweepOnly.spans)).toEqual({ baseline: 3, mutation: 1, control: 0, sweep: 3 });

      // Same verdicts, same reasons: the flag changes what is SPENT, not what is said.
      for (const other of [explicitFull, cut, sweepOnly]) {
        expect([...other.verdicts].sort()).toEqual([...shipped.verdicts].sort());
        expect([...other.reasons].sort()).toEqual([...shipped.reasons].sort());
        expect(other.controls.ledger).toBe('trusted');
      }
    },
    T,
  );
});
