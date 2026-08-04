import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { ProbeFeatureIdentity, ProbeRunReport } from '@cyanprint/contracts';
import { CyanError, PROBE_CONTRACT_VERSION, problem } from '@cyanprint/contracts';
import {
  checkProbeManifestDrift,
  declaredFeatureSetForRepo,
  exists,
  loadManifest,
  PROBE_MANIFEST_FILE,
  runProbeMatrix,
  summarizeProbeReport,
  writeProbeManifest,
  type ProbeControlsMode,
  type ProbeExecutionOptions,
  type ProbeMatrixRunResult,
  type ProbeSelectionInput,
  type ProbeSourcesInput,
} from '@cyanprint/core';
import { parseFlags, flagBool, flagString, parseParallel } from '../args';
import { failure, kv, printJson, printSection, success } from '../ui';

/**
 * `cyanprint probe` (FR12/FR13): prove feature promises against an ALREADY
 * materialized repo through the same `runProbeMatrix` engine as the test-flow
 * probe tier — there is no second execution path. Two pinned invocation modes:
 *
 * - explicit-source — `cyanprint probe <repo> --probes <dir> --features <file>`:
 *   the probe-author debug path; the manifest gate is SKIPPED (the run asserts
 *   nothing about any template's declared promises).
 * - declaration — `cyanprint probe <repo> --template <dir>`: the feature set is
 *   the repo's persisted `.cyan_state.yaml` union scoped to THIS `--template`'s
 *   own install contribution (see `declaredFeatureSetForRepo` in core) — so a
 *   multi-install repo's sibling features are proven only by their own
 *   `--template` runs, never leaked in here, while a template whose declarations
 *   drifted away from the repo's recorded promises fails loudly
 *   (`probe_declared_feature_drift`) instead of running a silently smaller
 *   matrix; the manifest drift gate fires (FR6) unless `--update-manifest` just
 *   regenerated it.
 */
export async function probeCommand(argv: string[]): Promise<void> {
  const { positional, flags } = parseFlags(argv);
  const json = flagBool(flags, 'json');
  const repo = positional[0];
  const templateFlag = flagString(flags, 'template');
  const probesFlag = flagString(flags, 'probes');
  const featuresFlag = flagString(flags, 'features');
  const updateManifest = flagBool(flags, 'update-manifest');
  const timings = flagBool(flags, 'timings');

  if (updateManifest) {
    if (!templateFlag) {
      throw new Error('--update-manifest requires --template <dir>: the committed probes.yaml lives in the template');
    }
    if (probesFlag || featuresFlag) {
      throw new Error(
        "--update-manifest regenerates a template's committed probes.yaml from its own declarations — " +
          'it cannot be combined with an explicit probe source (--probes/--features)',
      );
    }
    const templateDir = resolve(templateFlag);
    const manifest = await writeProbeManifest(templateDir);
    const manifestPath = join(templateDir, PROBE_MANIFEST_FILE);
    const probeCount = manifest.features.reduce((count, feature) => count + feature.probes.length, 0);
    if (json) {
      // Under --json, stdout must stay valid machine-readable JSON. When combined
      // with a run, the human manifest-update summary would corrupt the JSON run
      // payload printed below, so suppress it — the manifest was still regenerated
      // and the drift gate is satisfied. Standalone (no repo), the update is the
      // whole output, so emit it as JSON.
      if (!repo) {
        printJson({ status: 'updated', path: manifestPath, features: manifest.features.length, probes: probeCount });
      }
    } else {
      console.log(success(`wrote ${manifestPath}`));
      printSection('Manifest', [kv('features', manifest.features.length), kv('probes', probeCount)]);
    }
    if (!repo) {
      return;
    }
  }

  if (!repo) {
    throw new Error('probe requires a materialized repo path (or --update-manifest with --template)');
  }
  const repoPath = resolve(repo);
  if (!(await exists(repoPath))) {
    throw new Error(`materialized repo not found: ${repo}`);
  }

  if (templateFlag && (probesFlag || featuresFlag)) {
    throw new Error(
      'choose one probe source mode: --template <dir> (declarations) or --probes <dir> --features <file> (explicit source)',
    );
  }
  if (Boolean(probesFlag) !== Boolean(featuresFlag)) {
    throw new Error('explicit-source mode needs BOTH --probes <dir> and --features <file>');
  }

  let probeSources: ProbeSourcesInput;
  let features: ProbeFeatureIdentity[];
  if (probesFlag && featuresFlag) {
    const sourceDir = await normalizeProbeSource(probesFlag);
    probeSources = { mode: 'explicit-source', dir: sourceDir };
    features = await readFeatureSet(featuresFlag, sourceDir);
  } else if (templateFlag) {
    const templateDir = resolve(templateFlag);
    features = await declaredFeatureSetForRepo(repoPath, templateDir);
    if (features.length > 0 && !updateManifest) {
      // FR6, both entry points, one rule: probing a feature-declaring template via
      // its own declarations requires a committed, drift-free probes.yaml.
      await checkManifestGate(templateDir);
    }
    probeSources = { mode: 'declaration', templateDir };
  } else {
    throw new Error('probe needs a probe source: --template <dir>, or --probes <dir> with --features <file>');
  }

  if (features.length === 0) {
    // A valid no-op run (no composed template declares features) still honours
    // BOTH output surfaces: --report must produce the run report file at parity
    // with --json — automation may request the artifact regardless of whether
    // anything was probed. Build the empty payload once and route it through the
    // same write/emit path as a real matrix run.
    const emptyPayload = {
      mode: 'matrix' as const,
      repo: repoPath,
      source:
        probeSources.mode === 'declaration'
          ? { mode: probeSources.mode, template: probeSources.templateDir }
          : { mode: probeSources.mode, dir: probeSources.dir },
      counts: emptyCounts(),
      // Stamped even here, at parity with a real run — and parsing the flag on this
      // path too means a typo'd `--controls` fails loudly instead of being ignored.
      controls: { mode: parseControlsMode(flagString(flags, 'controls')) ?? 'full', ledger: 'trusted' as const },
      report: emptyReport(),
      note: 'no declared features to probe',
    };
    const reportPath = flagString(flags, 'report');
    if (reportPath) {
      await writeFile(reportPath, JSON.stringify(emptyPayload, null, 2), 'utf8');
    }
    if (json) {
      printJson(emptyPayload);
    } else {
      console.log(success(`nothing to probe: no composed template declares features for ${repo}`));
    }
    return;
  }

  const selection = buildSelection(flagString(flags, 'feature'), flagString(flags, 'probe'));
  const options: ProbeExecutionOptions = {
    parallelism: parseParallel(flagString(flags, 'parallel')),
    timeoutMs: parseTimeoutSeconds(flagString(flags, 'timeout')),
    keepSandboxes: flagBool(flags, 'keep-sandbox'),
    reuseSandboxes: flagBool(flags, 'reuse-sandboxes'),
    isolateEvalCache: flagBool(flags, 'isolate-eval-cache'),
    controls: parseControlsMode(flagString(flags, 'controls')),
  };

  const result = await runProbeMatrix({ repoPath, probeSources, features, selection, options });
  const summary = summarizeProbeReport(result.report);
  const counts = {
    proven: summary.proven,
    caught: summary.caught,
    missed: summary.missed,
    invalid: summary.invalid,
    broken: summary.broken,
  };
  // Selection is a debug mode: the report is labelled so nobody reads a
  // selected subset as full-matrix results (FR13).
  const mode: 'matrix' | 'selection' = selection ? 'selection' : 'matrix';
  const sandboxes = result.runs
    .filter(run => run.sandboxPath)
    .map(run => ({
      runIndex: run.runIndex,
      kind: run.kind,
      ...(run.mutation ? { mutation: run.mutation } : {}),
      sandboxPath: run.sandboxPath as string,
    }));
  const controls = controlsPayload(result.controls);
  const payload = {
    mode,
    repo: repoPath,
    source:
      probeSources.mode === 'declaration'
        ? { mode: probeSources.mode, template: probeSources.templateDir }
        : { mode: probeSources.mode, dir: probeSources.dir },
    counts,
    // Always stamped, in BOTH modes: a ledger consumer must be able to read which
    // validation strategy produced these verdicts without inferring it from counts.
    controls,
    report: result.report,
    ...(timings
      ? {
          timings: result.spans.map(span => ({
            runIndex: span.runIndex,
            role: span.role,
            feature: span.feature,
            probe: span.probe,
            durationMs: span.endedAt - span.startedAt,
          })),
        }
      : {}),
    ...(options.keepSandboxes ? { snapshotPath: result.snapshotPath, sandboxes } : {}),
  };

  const reportPath = flagString(flags, 'report');
  if (reportPath) {
    await writeFile(reportPath, JSON.stringify(payload, null, 2), 'utf8');
  }
  // An untrusted ledger fails the run: the end-of-matrix sweep reddened on the
  // healthy tree, so every verdict above was produced on a venue that degraded
  // during the matrix. Under the default `full` mode the ledger is always trusted,
  // so this can never change a default-mode exit code.
  const failed = counts.missed > 0 || counts.broken > 0 || result.controls.ledger === 'untrusted';
  if (json) {
    printJson(payload);
  } else {
    console.log(failed ? failure(`probe ${repo}`) : success(`probe ${repo}`));
    if (mode === 'selection') {
      console.log('selection run — a debug subset, not full-matrix results');
    }
    // Human output stays byte-identical in the default mode: the Controls section
    // appears only when something other than the shipped fan-out actually ran.
    if (result.controls.mode !== 'full' || result.controls.ledger === 'untrusted') {
      printSection('Controls', controlsRows(result.controls));
    }
    printSection('Verdicts', verdictRows(result.report));
    printSection('Summary', [
      kv('proven', counts.proven),
      kv('caught', counts.caught),
      kv('missed', counts.missed),
      kv('invalid', counts.invalid),
      kv('broken', counts.broken),
    ]);
    if (options.keepSandboxes) {
      printSection('Sandboxes (kept)', [
        kv('snapshot', result.snapshotPath),
        ...sandboxes.map(sandbox =>
          kv(
            sandbox.mutation
              ? `run ${sandbox.runIndex} (${sandbox.mutation.feature}/${sandbox.mutation.probe})`
              : `run ${sandbox.runIndex} (${sandbox.kind})`,
            sandbox.sandboxPath,
          ),
        ),
      ]);
    }
  }
  if (failed) {
    process.exitCode = 1;
  }
}

/** Re-throw drift failures with the author-facing regenerate hint attached. */
async function checkManifestGate(templateDir: string): Promise<void> {
  try {
    await checkProbeManifestDrift(templateDir);
  } catch (error) {
    if (error instanceof CyanError && error.problem.code === 'probe_manifest_drift') {
      throw new CyanError(
        problem(
          error.problem.category,
          error.problem.code,
          `${error.problem.message}\nRegenerate with: cyanprint probe --template ${templateDir} --update-manifest`,
          error.problem.details,
        ),
      );
    }
    throw error;
  }
}

/** Accept a template dir containing `probes/`, or the `probes/` folder itself. */
async function normalizeProbeSource(dir: string): Promise<string> {
  const absolute = resolve(dir);
  if (await exists(join(absolute, 'probes'))) {
    return absolute;
  }
  if (basename(absolute) === 'probes' && (await exists(absolute))) {
    return dirname(absolute);
  }
  throw new Error(`--probes must name a template dir containing probes/, or a probes folder itself: ${dir}`);
}

/**
 * Parse the `--features` JSON file: an array of `{template, name}` identities,
 * with bare-string names allowed when the probe source is a template dir whose
 * manifest supplies the owning `owner/name` ref.
 */
async function readFeatureSet(file: string, sourceDir: string): Promise<ProbeFeatureIdentity[]> {
  const parsed = JSON.parse(await readFile(isAbsolute(file) ? file : resolve(file), 'utf8')) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`--features file must contain a non-empty JSON array: ${file}`);
  }
  let sourceRef: string | undefined;
  const defaultTemplate = async (): Promise<string> => {
    if (!sourceRef) {
      try {
        const { manifest } = await loadManifest(sourceDir);
        sourceRef = `${manifest.owner}/${manifest.name}`;
      } catch {
        throw new Error(
          `--features entries given as bare names need a template-dir probe source to supply the owning template; ` +
            `use the {"template":"owner/name","name":"feature"} form instead (${file})`,
        );
      }
    }
    return sourceRef;
  };
  const features: ProbeFeatureIdentity[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string' && entry.length > 0) {
      features.push({ template: await defaultTemplate(), name: entry });
      continue;
    }
    if (
      entry &&
      typeof entry === 'object' &&
      typeof (entry as { template?: unknown }).template === 'string' &&
      typeof (entry as { name?: unknown }).name === 'string'
    ) {
      const identity = entry as { template: string; name: string };
      features.push({ template: identity.template, name: identity.name });
      continue;
    }
    throw new Error(`--features entries must be feature names or {"template","name"} objects: ${file}`);
  }
  return features;
}

function buildSelection(
  featureList: string | undefined,
  probeList: string | undefined,
): ProbeSelectionInput | undefined {
  const features = splitList(featureList);
  const probes = splitList(probeList);
  if (features.length === 0 && probes.length === 0) {
    return undefined;
  }
  return {
    ...(features.length > 0 ? { features } : {}),
    ...(probes.length > 0 ? { probes } : {}),
  };
}

function splitList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);
}

function verdictRows(report: ProbeRunReport): string[] {
  const rows: string[] = [];
  for (const feature of report.features) {
    rows.push(`${feature.template}#${feature.name}`);
    for (const probe of feature.probes) {
      rows.push(`  ${kv(probe.verdict, `${probe.name} — ${probe.description}`)}`);
      if (probe.reason) {
        rows.push(`    reason [${probe.reason.category}]: ${probe.reason.message}`);
      }
    }
  }
  return rows;
}

function emptyCounts(): Record<'proven' | 'caught' | 'missed' | 'invalid' | 'broken', number> {
  return { proven: 0, caught: 0, missed: 0, invalid: 0, broken: 0 };
}

function emptyReport(): ProbeRunReport {
  // Reuse the single source of truth for the contract version (as the normal report
  // builder in packages/core/src/probe/manifest.ts does) so the no-feature path can
  // never drift from the canonical value.
  return { contractVersion: PROBE_CONTRACT_VERSION, features: [] };
}

const CONTROLS_MODES: ProbeControlsMode[] = ['full', 'hash-sweep', 'sweep-only'];

/**
 * `--controls full|hash-sweep|sweep-only`. Omitted means the SHIPPED fan-out: the
 * flag is purely additive, so a run without it behaves exactly as cyanprint 4.9.2.
 *
 * - `full` — after every `caught`/`missed` mutation, re-execute every other
 *   feature's baselines in the same sandbox. B×(1+M) executions (workspace
 *   40×(1+31) = 1,280; bun-base 58×(1+41) = 2,436).
 * - `hash-sweep` — validate each mutation with a tree-integrity fingerprint
 *   (controls run only when the tree really differs) and bound venue health with
 *   one baseline sweep at the end. 2B+M executions (workspace 111, bun-base 157)
 *   — but only for a corpus whose mutations revert themselves; ones that leave the
 *   sabotage in the tree fingerprint dirty and fall back to the full pass.
 * - `sweep-only` — drop the per-mutation controls outright, keep the end sweep.
 *   The same 2B+M with no revert assumption.
 */
function parseControlsMode(value: string | undefined): ProbeControlsMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  const mode = CONTROLS_MODES.find(candidate => candidate === value);
  if (!mode) {
    throw new Error(`--controls must be one of ${CONTROLS_MODES.map(m => `"${m}"`).join(', ')}, got "${value}"`);
  }
  return mode;
}

/**
 * The machine-readable controls stamp. Hash-guard arms are summarised by count
 * plus the dirty ones named individually — a dirty arm is the interesting case
 * (it fell back to the full control pass) and there should be very few of them.
 */
function controlsPayload(controls: ProbeMatrixRunResult['controls']) {
  const dirty = controls.hashGuards.filter(guard => guard.tree === 'dirty');
  const unavailable = controls.hashGuards.filter(guard => guard.tree === 'unavailable');
  return {
    mode: controls.mode,
    ledger: controls.ledger,
    ...(controls.untrustedReason ? { untrustedReason: controls.untrustedReason } : {}),
    ...(controls.hashGuards.length > 0
      ? {
          hashGuard: {
            guarded: controls.hashGuards.length,
            clean: controls.hashGuards.length - dirty.length - unavailable.length,
            dirty: dirty.length,
            unavailable: unavailable.length,
            /** Arms that fell back to the full control pass, and why. */
            fellBack: [...dirty, ...unavailable].map(guard => ({
              runIndex: guard.runIndex,
              mutation: guard.mutation,
              tree: guard.tree,
              difference: guard.difference,
            })),
            totalDurationMs: controls.hashGuards.reduce((total, guard) => total + guard.durationMs, 0),
          },
        }
      : {}),
    ...(controls.endSweep ? { endSweep: controls.endSweep } : {}),
  };
}

function controlsRows(controls: ProbeMatrixRunResult['controls']): string[] {
  const payload = controlsPayload(controls);
  const rows = [kv('mode', payload.mode), kv('ledger', payload.ledger)];
  if (payload.hashGuard) {
    rows.push(
      kv(
        'hash guard',
        `${payload.hashGuard.clean} clean / ${payload.hashGuard.dirty} dirty / ` +
          `${payload.hashGuard.unavailable} unavailable of ${payload.hashGuard.guarded} ` +
          `(${payload.hashGuard.totalDurationMs}ms)`,
      ),
    );
    for (const arm of payload.hashGuard.fellBack) {
      rows.push(`  ${kv(`${arm.mutation.feature}/${arm.mutation.probe}`, `${arm.tree}: ${arm.difference}`)}`);
    }
  }
  if (payload.endSweep) {
    rows.push(
      kv(
        'end sweep',
        payload.endSweep.ran
          ? `${payload.endSweep.failures.length} failure(s)`
          : `not run — ${payload.endSweep.skipped}`,
      ),
    );
    for (const sweepFailure of payload.endSweep.failures) {
      rows.push(`  ${kv(`${sweepFailure.feature}/${sweepFailure.probe}`, sweepFailure.reason)}`);
    }
  }
  if (payload.untrustedReason) {
    rows.push(kv('untrusted', payload.untrustedReason));
  }
  return rows;
}

function parseTimeoutSeconds(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`--timeout must be a positive number of seconds, got "${value}"`);
  }
  return Math.round(parsed * 1000);
}
