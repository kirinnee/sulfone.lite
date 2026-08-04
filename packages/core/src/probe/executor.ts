import { availableParallelism } from 'node:os';
import type { ProbeVerdict, ProbeVerdictReason } from '@cyanprint/contracts';
import { markEngineRunDirRetained } from '@cyanprint/contracts/run-dir';
import { mapWithConcurrency } from '../util';
import { ProbeSetupError, prepareProbeSandboxSource, type ProbeSandbox } from './sandbox';
import { runProbeInSubprocess, type ProbeOutcome, type ProbeProcessResult } from './probe-process';
import {
  buildProbeMatrix,
  mergeProbeRunConfig,
  probeKey,
  type PlannedProbe,
  type ProbeRunPlan,
  type ResolvedFeatureProbes,
} from './matrix';
import { captureTreeIntegrity, diffTreeIntegrity, formatTreeIntegrityDiff, type TreeIntegrity } from './tree-integrity';

/** Engine default per-probe timeout (FR10); per-probe `timeoutMs` overrides it. */
export const DEFAULT_PROBE_TIMEOUT_MS = 120_000;

/**
 * How a mutation's verdict is validated.
 *
 * - `full` — the SHIPPED behaviour and the default: after every mutation probe
 *   that reached `caught`/`missed`, re-execute every OTHER feature's baselines in
 *   the same sandbox. Executions = B×(1+M) (workspace 40×(1+31) = 1,280;
 *   bun-base 58×(1+41) = 2,436).
 * - `hash-sweep` — design option (d)+(b′): validate each mutation with a tree
 *   integrity fingerprint instead (controls run only when the tree actually
 *   differs), plus ONE full baseline sweep after the last run whose redness marks
 *   the LEDGER untrusted rather than a random arm. Executions = 2B+M
 *   (workspace **111**, bun-base **157** — an 11.5× / 15.5× cut) **only for a
 *   corpus whose mutation probes revert themselves** — see the caveat below.
 * - `sweep-only` — design option (b): skip the per-mutation controls
 *   unconditionally and buy venue health from the baseline run plus the same
 *   end-of-matrix sweep. Executions = 2B+M with NO revert assumption, so this is
 *   the mode that reaches 111 / 157 on a corpus of non-reverting mutations.
 *
 * Rationale, from 94 historical reports (3,313 reasoned arms, 482
 * `control_failed`): controls structurally cannot produce `caught`/`missed`, so
 * the fan-out has never found a product defect. 476 of the 482 red controls were
 * apparatus failures amplified per-mutation; the 6 that mattered were state leaks
 * — which a fingerprint catches more strictly than re-running checks does.
 *
 * **The `hash-sweep` revert assumption, measured 2026-08-04.** Option (d) rests on
 * "the mutation probe cleans up after itself, so a clean fingerprint proves it
 * did". That is not true of the diene corpora as they stand: their mutations write
 * the sabotage and return with it still in the tree (for example
 * `mutation-bun-biome-caught` appends a loose-equality statement and never
 * restores the file). Every arm therefore fingerprints DIRTY and falls back to the
 * full control pass — semantics are preserved and the cost is only the extra tree
 * walk (~18ms/arm measured), but no execution is saved. Measured on
 * `probe-fixture-gated`: 5 of 5 arms dirty. `hash-sweep` becomes the better option
 * once mutation probes revert; `sweep-only` is the one that cuts executions today.
 */
export type ProbeControlsMode = 'full' | 'hash-sweep' | 'sweep-only';

/** One mutation's hash-guard outcome under `hash-sweep`. */
export type ProbeHashGuardRecord = {
  runIndex: number;
  mutation: { feature: string; probe: string };
  /**
   * - `clean` — the fingerprint is unchanged: the arm keeps its verdict, controls skipped.
   * - `dirty` — something moved: the full control pass ran as in `full` mode.
   * - `unavailable` — the fingerprint could not be taken; the full control pass ran.
   */
  tree: 'clean' | 'dirty' | 'unavailable';
  /** What differed (dirty), or why the fingerprint was unavailable. */
  difference?: string;
  /** Wall time spent on the guard itself — the cost this option is trading against. */
  durationMs: number;
};

/** The end-of-matrix baseline sweep (b′). */
export type ProbeEndSweepRecord = {
  /** Its own run index, past every matrix run. */
  runIndex: number;
  ran: boolean;
  /** Why the sweep did not run (nothing to sweep, or it could not be prepared). */
  skipped?: string;
  failures: Array<{ feature: string; probe: string; reason: string }>;
};

/**
 * How this run's mutation verdicts were validated, and whether the ledger as a
 * whole can be trusted. `untrusted` is a LEDGER-level statement (venue rot
 * somewhere during the matrix) and deliberately not a verdict on any single arm:
 * the historical record says per-mutation attribution of a red control was wrong
 * 476 times out of 482.
 */
export type ProbeControlsOutcome = {
  mode: ProbeControlsMode;
  ledger: 'trusted' | 'untrusted';
  untrustedReason?: string;
  hashGuards: ProbeHashGuardRecord[];
  endSweep?: ProbeEndSweepRecord;
};

export type ProbeExecutionOptions = {
  /**
   * Concurrent runs. Default = min(number of runs, os.availableParallelism()) —
   * the machine maximum, never all-runs-at-once on matrices larger than the core
   * count, which also bounds peak sandbox disk to ≈ parallelism × repo size.
   * An explicit value overrides in either direction.
   */
  parallelism?: number;
  /** Engine-level default per-probe timeout override (per-probe values still win). */
  timeoutMs?: number;
  /** Retain run sandboxes and the snapshot instead of removing them (NFC3). */
  keepSandboxes?: boolean;
  /**
   * Keep one run sandbox per matrix worker and restore it between runs instead of
   * copying and deleting a fresh tree for every run. Disabled by default so the
   * shipped lifecycle and its retained-sandbox shape remain byte-identical.
   * Measured with captured-env plus `sweep-only` (2026-08-04): 430.46s →
   * 459.48s, fingerprint clean. The controls cut removes most treefmt cache
   * opportunity and repeated `setup.post` costs more than the saved copy, so use
   * this only when a corpus demonstrates a different cost shape.
   */
  reuseSandboxes?: boolean;
  /** Give each matrix worker an isolated, stable Nix eval cache (experimental). */
  isolateEvalCache?: boolean;
  /** Parent directory for the engine-managed sandbox tree. */
  sandboxRoot?: string;
  /** Mutation-verdict validation strategy; defaults to the shipped `full` fan-out. */
  controls?: ProbeControlsMode;
};

/** A probe execution interval, for overlap/serialization assertions (AC11). */
export type ProbeExecutionSpan = {
  runIndex: number;
  /** `sweep` only ever appears under `controls: 'hash-sweep'`. */
  role: 'baseline' | 'mutation' | 'control' | 'sweep';
  feature: string;
  probe: string;
  startedAt: number;
  endedAt: number;
};

export type ProbeRunRecord = {
  runIndex: number;
  /** `sweep` only ever appears under `controls: 'hash-sweep'`. */
  kind: 'baseline' | 'mutation' | 'sweep';
  mutation?: { feature: string; probe: string };
  /** Present only when `keepSandboxes` retained the run's sandbox. */
  sandboxPath?: string;
  startedAt: number;
  endedAt: number;
};

export type ProbeMatrixExecution = {
  /** Verdict per probe, keyed by `probeKey(feature, probe.name)`. */
  verdicts: Map<string, ProbeVerdict>;
  /** Required provenance for every `broken`/`invalid` verdict. */
  reasons: Map<string, ProbeVerdictReason>;
  runs: ProbeRunRecord[];
  spans: ProbeExecutionSpan[];
  /** The retained snapshot path (only when `keepSandboxes`). */
  snapshotPath?: string;
  /** Which validation strategy ran, and whether the ledger is trustworthy. */
  controls: ProbeControlsOutcome;
};

/**
 * Execute the full run matrix for a resolved feature set: runs in parallel,
 * probes within a run sequential, one fresh snapshot-forked sandbox per run,
 * per-probe timeouts enforced by isolated-subprocess process-tree kill, and
 * conservative attribution of red in-run controls (FR7/FR9/FR10). Every probe
 * runs in its own child process (see `probe-process.ts`) — there is no in-process
 * execution path, so the timeout is an absolute external boundary.
 */
export async function executeProbeMatrix(args: {
  repoPath: string;
  features: ResolvedFeatureProbes[];
  options?: ProbeExecutionOptions;
}): Promise<ProbeMatrixExecution> {
  const options = args.options ?? {};
  const runs = buildProbeMatrix(args.features);
  const config = mergeProbeRunConfig(args.features);
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const controlsMode: ProbeControlsMode = options.controls ?? 'full';
  const hashGuards: ProbeHashGuardRecord[] = [];

  let source;
  try {
    source = await prepareProbeSandboxSource({
      repoPath: args.repoPath,
      sandbox: config.sandbox,
      setup: config.setup,
      sandboxRoot: options.sandboxRoot,
      commandTimeoutMs: defaultTimeoutMs,
    });
  } catch (error) {
    if (error instanceof ProbeSetupError) {
      // setup.pre failed: every run is affected, so every probe is `broken`.
      const verdicts = allBrokenVerdicts(runs);
      const reason = setupReason(error);
      return {
        verdicts,
        reasons: new Map([...verdicts.keys()].map(key => [key, reason])),
        runs: [],
        spans: [],
        // setup.pre never ran, so no sandbox ever existed: nothing was validated
        // and there is nothing to sweep. Every arm is already `broken`.
        controls: {
          mode: controlsMode,
          ledger: 'trusted',
          hashGuards: [],
          ...(controlsMode !== 'full'
            ? {
                endSweep: {
                  runIndex: runs.length,
                  ran: false,
                  skipped: `setup.pre failed: ${error.message}`,
                  failures: [],
                },
              }
            : {}),
        },
      };
    }
    throw error;
  }

  const verdicts = new Map<string, ProbeVerdict>();
  const reasons = new Map<string, ProbeVerdictReason>();
  const spans: ProbeExecutionSpan[] = [];
  const runRecords: ProbeRunRecord[] = [];
  // `mapWithConcurrency` is `Promise.all`-backed: a rejecting worker settles the whole
  // call immediately while sibling workers keep running in the background. Rethrowing
  // straight out of the mapped callback would race the `finally` below — `source.dispose()`
  // (which deletes the sandbox root) could run while other `executeRun`s are still using
  // sandboxes under it. Instead, swallow per-run errors into `firstError` so every worker
  // runs to completion (every run settles) before dispose, then surface the first error.
  let firstError: unknown;
  const controls: ProbeControlsOutcome = { mode: controlsMode, ledger: 'trusted', hashGuards };
  try {
    const parallelism = options.parallelism ?? Math.min(runs.length, availableParallelism());
    // A worker owns its sandbox exclusively. On its first run it forks the frozen
    // snapshot; every later run resets that same path. This avoids the serial
    // copyTree/rm lifecycle and, crucially, gives path-keyed tools (treefmt) a
    // stable cache key without allowing two runs to ever share mutable state.
    const reusableSandboxes = new Map<number, ProbeSandbox>();
    await mapWithConcurrency(runs, parallelism, async (run, runIndex, workerIndex) => {
      const startedAt = Date.now();
      try {
        const record = await executeRun({
          source,
          run,
          runIndex,
          defaultTimeoutMs,
          verdicts,
          reasons,
          spans,
          options,
          controlsMode,
          hashGuards,
          probeEnv: options.isolateEvalCache
            ? { XDG_CACHE_HOME: `${source.root}/xdg-cache-${workerIndex}` }
            : undefined,
          acquireSandbox: options.reuseSandboxes
            ? async () => {
                const existing = reusableSandboxes.get(workerIndex);
                if (existing) {
                  await existing.restore();
                  return existing;
                }
                const created = await source.createRun();
                reusableSandboxes.set(workerIndex, created);
                return created;
              }
            : undefined,
        });
        runRecords.push({ ...record, runIndex, kind: run.kind, startedAt, endedAt: Date.now() });
      } catch (error) {
        firstError ??= error;
      }
    });
    if (controlsMode !== 'full' && firstError === undefined) {
      // (b′): ONE full baseline pass in a fresh restore after the last run. Its
      // redness bounds F2 venue rot (a degraded docker daemon, a vanished tool, a
      // locked cache) for the whole matrix without paying B controls per mutation.
      const sweep = await executeEndOfMatrixSweep({
        source,
        runs,
        runIndex: runs.length,
        defaultTimeoutMs,
        spans,
        options,
        runRecords,
      });
      controls.endSweep = sweep;
      if (sweep.failures.length > 0) {
        controls.ledger = 'untrusted';
        controls.untrustedReason =
          'end-of-matrix baseline sweep failed on the healthy tree — the venue degraded during the matrix, ' +
          `so no arm in this ledger can be trusted: ${sweep.failures
            .map(failure => `${failure.feature}/${failure.probe}: ${failure.reason}`)
            .join('; ')}`;
      } else if (sweep.skipped && sweep.skipped !== NOTHING_TO_SWEEP) {
        controls.ledger = 'untrusted';
        controls.untrustedReason = `end-of-matrix baseline sweep could not run: ${sweep.skipped}`;
      }
    }
  } finally {
    if (options.keepSandboxes) {
      // Retained sandboxes are evidence for a human to read after this process is gone,
      // so mark them: the run-dir reaper treats an unmarked root whose owner has exited
      // as abandoned state and would otherwise delete exactly what NFC3 kept.
      await markEngineRunDirRetained(source.root);
    } else {
      await source.dispose();
    }
  }
  if (firstError) {
    throw firstError;
  }
  runRecords.sort((left, right) => left.runIndex - right.runIndex);
  return {
    verdicts,
    reasons,
    runs: runRecords,
    spans,
    snapshotPath: options.keepSandboxes ? source.snapshotPath : undefined,
    controls,
  };
}

/** Sweep skip reason that is NOT venue rot: the matrix had no mutation to bound. */
const NOTHING_TO_SWEEP = 'the matrix contained no mutation run to bound';

/**
 * (b′) The end-of-matrix baseline sweep: every feature's baseline probes once
 * more, in a FRESH sandbox forked from the frozen snapshot, after the last matrix
 * run has settled.
 *
 * It never writes a verdict. Its whole job is to answer one question about the
 * VENUE — "was this machine still healthy when the matrix finished?" — because
 * the per-mutation control fan-out that used to answer it per arm is exactly what
 * `hash-sweep` removes. A red sweep therefore marks the ledger untrusted; it does
 * not redden an arm, since it cannot know which arm (if any) ran while the venue
 * was sick. Re-running the matrix bisect-style is still available and still costs
 * less than what `full` pays on every single run.
 */
async function executeEndOfMatrixSweep(args: {
  source: Awaited<ReturnType<typeof prepareProbeSandboxSource>>;
  runs: ProbeRunPlan[];
  runIndex: number;
  defaultTimeoutMs: number;
  spans: ProbeExecutionSpan[];
  options: ProbeExecutionOptions;
  runRecords: ProbeRunRecord[];
}): Promise<ProbeEndSweepRecord> {
  const baselinePlan = args.runs.find(
    (run): run is Extract<ProbeRunPlan, { kind: 'baseline' }> => run.kind === 'baseline',
  );
  const baselines = baselinePlan?.baselines ?? [];
  if (baselines.length === 0 || !args.runs.some(run => run.kind === 'mutation')) {
    return { runIndex: args.runIndex, ran: false, skipped: NOTHING_TO_SWEEP, failures: [] };
  }

  const startedAt = Date.now();
  let sandbox;
  try {
    sandbox = await args.source.createRun();
  } catch (error) {
    // A sweep sandbox that cannot even be prepared (setup.post now fails, disk
    // gone) IS venue rot — report it as an unavailable sweep, never as a green one.
    return {
      runIndex: args.runIndex,
      ran: false,
      skipped: error instanceof Error ? error.message : String(error),
      failures: [],
    };
  }

  const failures: ProbeEndSweepRecord['failures'] = [];
  try {
    for (const planned of baselines) {
      const result = await executeProbe(planned, 'sweep', {
        runIndex: args.runIndex,
        sandbox: sandbox.path,
        defaultTimeoutMs: args.defaultTimeoutMs,
        // The sweep asserts nothing about individual probes, so it is handed
        // throwaway maps: a sweep result must never overwrite a matrix verdict.
        verdicts: new Map(),
        reasons: new Map(),
        spans: args.spans,
        controlsMode: 'hash-sweep',
        hashGuards: [],
      });
      if (baselineVerdict(result.outcome) === 'broken') {
        failures.push({
          feature: `${planned.feature.template}#${planned.feature.name}`,
          probe: planned.probe.name,
          reason: result.reason ?? result.outcome,
        });
      }
    }
  } finally {
    if (!args.options.keepSandboxes) {
      await sandbox.dispose();
    }
  }
  args.runRecords.push({
    runIndex: args.runIndex,
    kind: 'sweep',
    ...(args.options.keepSandboxes ? { sandboxPath: sandbox.path } : {}),
    startedAt,
    endedAt: Date.now(),
  });
  return { runIndex: args.runIndex, ran: true, failures };
}

async function executeRun(args: {
  source: Awaited<ReturnType<typeof prepareProbeSandboxSource>>;
  run: ProbeRunPlan;
  runIndex: number;
  defaultTimeoutMs: number;
  verdicts: Map<string, ProbeVerdict>;
  reasons: Map<string, ProbeVerdictReason>;
  spans: ProbeExecutionSpan[];
  options: ProbeExecutionOptions;
  controlsMode: ProbeControlsMode;
  hashGuards: ProbeHashGuardRecord[];
  /** Acquires this worker's exclusive sandbox and restores it when it already exists (E1 opt-in). */
  acquireSandbox?: () => Promise<ProbeSandbox>;
  probeEnv?: Record<string, string>;
}): Promise<{ mutation?: { feature: string; probe: string }; sandboxPath?: string }> {
  const { run, runIndex, defaultTimeoutMs, verdicts, spans } = args;
  const mutationLabel =
    run.kind === 'mutation'
      ? { feature: `${run.mutation.feature.template}#${run.mutation.feature.name}`, probe: run.mutation.probe.name }
      : undefined;

  let sandbox: ProbeSandbox;
  try {
    sandbox = args.acquireSandbox ? await args.acquireSandbox() : await args.source.createRun();
  } catch (error) {
    if (error instanceof ProbeSetupError) {
      // setup.post failed: this run is affected — every probe it carries is `broken`.
      for (const planned of plannedProbesOf(run)) {
        const key = probeKey(planned.feature, planned.probe.name);
        verdicts.set(key, 'broken');
        args.reasons.set(key, setupReason(error));
      }
      return { mutation: mutationLabel };
    }
    throw error;
  }

  const ctx: RunContext = {
    runIndex,
    sandbox: sandbox.path,
    defaultTimeoutMs,
    verdicts,
    reasons: args.reasons,
    spans,
    controlsMode: args.controlsMode,
    hashGuards: args.hashGuards,
    probeEnv: args.probeEnv,
  };
  try {
    if (run.kind === 'baseline') {
      await executeBaselineRun(run, ctx);
    } else {
      // (d) The hash guard's reference is taken HERE — after `createRun()` ran
      // `setup.post`, before the mutation probe touches anything. So whatever setup
      // legitimately leaves in the tree is part of the reference, and the guard
      // asks only "did this probe change the tree?", never "is the tree pristine?".
      if (args.controlsMode === 'hash-sweep') {
        ctx.integrityBefore = await captureTreeIntegrity(sandbox.path).catch(error => {
          ctx.integrityUnavailable = error instanceof Error ? error.message : String(error);
          return undefined;
        });
      }
      await executeMutationRun(run, ctx);
    }
  } finally {
    if (!args.options.keepSandboxes && !args.options.reuseSandboxes) {
      await sandbox.dispose();
    }
  }
  return { mutation: mutationLabel, sandboxPath: args.options.keepSandboxes ? sandbox.path : undefined };
}

type RunContext = {
  runIndex: number;
  sandbox: string;
  defaultTimeoutMs: number;
  verdicts: Map<string, ProbeVerdict>;
  reasons: Map<string, ProbeVerdictReason>;
  spans: ProbeExecutionSpan[];
  controlsMode: ProbeControlsMode;
  hashGuards: ProbeHashGuardRecord[];
  probeEnv?: Record<string, string>;
  /** Pre-mutation tree fingerprint (`hash-sweep` mutation runs only). */
  integrityBefore?: TreeIntegrity;
  /** Why no fingerprint could be taken — the guard then falls back to full controls. */
  integrityUnavailable?: string;
};

/**
 * The baseline run: every feature's baseline probes against the untouched
 * snapshot. A broken baseline (author failure, sandbox-op failure, or timeout)
 * marks the WHOLE run untrusted: every probe in it is reported `broken` (FR7 —
 * ambiguity always lands on `broken`). `invalid` baselines assert nothing but do
 * not untrust the run.
 */
async function executeBaselineRun(run: Extract<ProbeRunPlan, { kind: 'baseline' }>, ctx: RunContext): Promise<void> {
  const outcomes = new Map<string, { planned: PlannedProbe; result: ProbeProcessResult }>();
  const failures: Array<{ planned: PlannedProbe; result: ProbeProcessResult }> = [];
  for (const planned of run.baselines) {
    const result = await executeProbe(planned, 'baseline', ctx);
    outcomes.set(probeKey(planned.feature, planned.probe.name), { planned, result });
    if (
      result.outcome === 'author-failed' ||
      result.outcome === 'op-failed' ||
      result.outcome === 'timeout' ||
      result.outcome === 'engine-failed'
    ) {
      failures.push({ planned, result });
    }
  }
  for (const [key, { result }] of outcomes) {
    const verdict = baselineVerdict(result.outcome);
    const finalVerdict = failures.length > 0 && verdict === 'proven' ? 'broken' : verdict;
    ctx.verdicts.set(key, finalVerdict);
    if (finalVerdict === 'invalid') {
      ctx.reasons.set(key, outcomeReason(result));
    } else if (verdict === 'broken') {
      ctx.reasons.set(key, outcomeReason(result, 'baseline_failed'));
    } else if (finalVerdict === 'broken') {
      ctx.reasons.set(key, {
        category: 'baseline_run_untrusted',
        message: `baseline run was untrusted because ${failures.map(formatFailure).join('; ')}`,
      });
    }
  }
}

/**
 * One mutation run: the single fault, then every other feature's baseline probes
 * as in-run controls against the sabotaged tree. Attribution of a red control:
 * ONLY a legitimate author-level red (`author-failed` — the control's own gate
 * assertion fired) is an attributed overlap when its feature is listed in the
 * mutation's `expectedImpact`; the run then stays trusted. Every other non-pass
 * outcome — `timeout`, `op-failed`, `engine-failed`, `inapplicable` — is an
 * infrastructure/validity failure OUTSIDE the experiment and can never be
 * attributed away: it marks the run untrusted and the mutation's verdict `broken`,
 * never counted as `caught`, even when the control's feature is in `expectedImpact`
 * (a control that failed to load, hit an unsafe sandbox op, or was inapplicable
 * proves nothing about legitimate overlap — the conservative trust model lands it
 * on `broken`). Controls are skipped when the mutation was `invalid` (the
 * experiment never ran) or already `broken`.
 *
 * Under `controls: 'hash-sweep'` the control pass is guarded: a clean tree
 * fingerprint validates the arm on its own and the controls are skipped, so the
 * attribution rules below apply only to the dirty/unavailable fallback. Under the
 * default `full` mode nothing here changes — no fingerprint is taken at all.
 *
 * Feature identity is (source template, name): a mutation's bare `expectedImpact`
 * names are its OWN source template's feature names, so the match is scoped to
 * controls from that same template. A same-named feature from a DIFFERENT template
 * is a different feature and is never attributed away — its redness conservatively
 * marks the run `broken` (same-named features must never collapse across templates).
 */
async function executeMutationRun(run: Extract<ProbeRunPlan, { kind: 'mutation' }>, ctx: RunContext): Promise<void> {
  const key = probeKey(run.mutation.feature, run.mutation.probe.name);
  const result = await executeProbe(run.mutation, 'mutation', ctx);
  let verdict = mutationVerdict(result.outcome);
  let reason: ProbeVerdictReason | undefined =
    verdict === 'invalid' || verdict === 'broken' ? outcomeReason(result) : undefined;

  if (verdict === 'caught' || verdict === 'missed') {
    // (b): `sweep-only` drops the per-mutation controls outright. It makes no claim
    // about this mutation's cleanup — the baseline run and the end-of-matrix sweep
    // bound venue health, and the record says per-mutation attribution of a red
    // control was wrong 476 of 482 times anyway. This is the mode that actually
    // cuts executions on a corpus whose mutations do not revert themselves.
    if (ctx.controlsMode === 'sweep-only') {
      ctx.verdicts.set(key, verdict);
      return;
    }
    // (d): under `hash-sweep` a clean fingerprint IS the validity proof for this
    // arm, so the B controls are skipped. Anything else — a real difference, or a
    // fingerprint we could not take — falls back to the shipped control pass, so
    // old semantics are preserved for exactly the suspicious case.
    if (ctx.controlsMode === 'hash-sweep') {
      const guard = await evaluateHashGuard(run, ctx);
      ctx.hashGuards.push(guard);
      if (guard.tree === 'clean') {
        ctx.verdicts.set(key, verdict);
        return;
      }
    }
    const mutationTemplate = run.mutation.feature.template;
    const expectedImpact = new Set(run.mutation.probe.expectedImpact ?? []);
    for (const control of run.controls) {
      const controlResult = await executeProbe(control, 'control', ctx);
      if (controlResult.outcome === 'passed') {
        continue;
      }
      // Only an author-level red gate is legitimate expected overlap. `timeout`,
      // `op-failed`, `engine-failed`, and `inapplicable` are outside-the-experiment
      // failures that must still untrust the run — they are never attributed away.
      const attributed =
        controlResult.outcome === 'author-failed' &&
        control.feature.template === mutationTemplate &&
        expectedImpact.has(control.feature.name);
      if (attributed) {
        continue; // attributed overlap: this control's own gate legitimately reddened.
      }
      verdict = 'broken';
      reason = {
        category: 'control_failed',
        message: `control ${control.feature.template}#${control.feature.name}/${control.probe.name} failed: ${
          controlResult.reason ?? controlResult.outcome
        }`,
      };
      break;
    }
  }
  ctx.verdicts.set(key, verdict);
  if (reason) {
    ctx.reasons.set(key, reason);
  }
}

/**
 * (d) Compare the sandbox against the pre-mutation fingerprint.
 *
 * `clean` means the mutation probe provably reverted itself byte-and-mtime-exact,
 * which is a STRICTLY STRONGER statement than "every other feature's baseline
 * still passes": a checker only notices differences it happens to look at, the
 * fingerprint notices all of them. `dirty` and `unavailable` both hand the arm
 * back to the shipped control pass.
 *
 * Coverage caveat, recorded in the guard so no report overstates it: roots that
 * were ALREADY ignored when the guard started (dependency and cache trees
 * `setup.pre` materialized) are not walked. Paths the mutation itself creates are
 * always walked, even when an ignore rule matches them.
 */
async function evaluateHashGuard(
  run: Extract<ProbeRunPlan, { kind: 'mutation' }>,
  ctx: RunContext,
): Promise<ProbeHashGuardRecord> {
  const mutation = {
    feature: `${run.mutation.feature.template}#${run.mutation.feature.name}`,
    probe: run.mutation.probe.name,
  };
  const startedAt = Date.now();
  const unavailable = (difference: string): ProbeHashGuardRecord => ({
    runIndex: ctx.runIndex,
    mutation,
    tree: 'unavailable',
    difference,
    durationMs: Date.now() - startedAt,
  });
  if (!ctx.integrityBefore) {
    return unavailable(ctx.integrityUnavailable ?? 'no pre-mutation fingerprint was taken');
  }
  let after: TreeIntegrity;
  try {
    // The SAME skip set as the reference capture: a path the mutation newly created
    // must be fingerprinted even when an ignore rule now matches it, or a leak into
    // a freshly-ignored path would read as clean.
    after = await captureTreeIntegrity(ctx.sandbox, { ignoredRoots: ctx.integrityBefore.skippedIgnoredRoots });
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
  if (after.digest === ctx.integrityBefore.digest) {
    return { runIndex: ctx.runIndex, mutation, tree: 'clean', durationMs: Date.now() - startedAt };
  }
  return {
    runIndex: ctx.runIndex,
    mutation,
    tree: 'dirty',
    difference: formatTreeIntegrityDiff(diffTreeIntegrity(ctx.integrityBefore, after)),
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Execute one probe in an ISOLATED child process (see `probe-process.ts`). The
 * per-probe timeout is enforced from outside that process, so it is an absolute
 * boundary: a probe that blocks synchronously or keeps working after its deadline
 * is killed with its whole process tree and reported `timeout` — it can neither
 * hang the matrix nor mutate the sandbox after the deadline (FR10, AC6). A probe
 * with no resolved `source` cannot be isolated, so it is treated as an engine
 * failure (`broken`) rather than silently run in-process — production always
 * attaches a source (see `resolve.ts`); a missing one is a bug, never a verdict.
 */
async function executeProbe(
  planned: PlannedProbe,
  role: ProbeExecutionSpan['role'],
  ctx: RunContext,
): Promise<ProbeProcessResult> {
  const timeoutMs = planned.probe.timeoutMs ?? ctx.defaultTimeoutMs;
  const startedAt = Date.now();
  const result: ProbeProcessResult = planned.source
    ? await runProbeInSubprocess({
        source: planned.source,
        feature: planned.feature,
        probeName: planned.probe.name,
        sandboxPath: ctx.sandbox,
        timeoutMs,
        env: ctx.probeEnv,
      })
    : { outcome: 'engine-failed', reason: 'resolved probe has no isolated runner source' };
  ctx.spans.push({
    runIndex: ctx.runIndex,
    role,
    feature: `${planned.feature.template}#${planned.feature.name}`,
    probe: planned.probe.name,
    startedAt,
    endedAt: Date.now(),
  });
  return result;
}

function baselineVerdict(outcome: ProbeOutcome): ProbeVerdict {
  switch (outcome) {
    case 'passed':
      return 'proven';
    case 'inapplicable':
      return 'invalid';
    default:
      // author-failed / op-failed / timeout / engine-failed: a failing baseline is `broken`.
      return 'broken';
  }
}

function mutationVerdict(outcome: ProbeOutcome): ProbeVerdict {
  switch (outcome) {
    case 'passed':
      return 'caught';
    case 'author-failed':
      // The author's own assertion fired: the gate stayed green — the false green.
      return 'missed';
    case 'op-failed':
    case 'inapplicable':
      // The sabotage could not be applied / preconditions absent: asserts nothing.
      return 'invalid';
    case 'timeout':
    case 'engine-failed':
      // Timed out, or the engine failed to run the probe: outside the experiment.
      return 'broken';
  }
}

function allBrokenVerdicts(runs: ProbeRunPlan[]): Map<string, ProbeVerdict> {
  const verdicts = new Map<string, ProbeVerdict>();
  for (const run of runs) {
    for (const planned of plannedProbesOf(run)) {
      verdicts.set(probeKey(planned.feature, planned.probe.name), 'broken');
    }
  }
  return verdicts;
}

function setupReason(error: ProbeSetupError): ProbeVerdictReason {
  return { category: `setup_${error.phase}_failed`, message: error.message };
}

function outcomeReason(result: ProbeProcessResult, category?: string): ProbeVerdictReason {
  return {
    category: category ?? outcomeCategory(result.outcome),
    message: result.reason ?? `probe ended with ${result.outcome} without diagnostic output`,
  };
}

function outcomeCategory(outcome: ProbeOutcome): string {
  switch (outcome) {
    case 'inapplicable':
      return 'probe_inapplicable';
    case 'op-failed':
      return 'sandbox_operation_failed';
    case 'timeout':
      return 'probe_timeout';
    case 'engine-failed':
      return 'engine_failed';
    case 'author-failed':
      return 'probe_assertion_failed';
    case 'passed':
      return 'probe_passed';
  }
}

function formatFailure(failure: { planned: PlannedProbe; result: ProbeProcessResult }): string {
  return `${failure.planned.feature.template}#${failure.planned.feature.name}/${failure.planned.probe.name}: ${
    failure.result.reason ?? failure.result.outcome
  }`;
}

function plannedProbesOf(run: ProbeRunPlan): PlannedProbe[] {
  return run.kind === 'baseline' ? run.baselines : [run.mutation];
}
