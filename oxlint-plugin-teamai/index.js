import { register } from 'node:module';
import { definePlugin } from '@oxlint/plugins';

import homeEnv from './rules/home-env.js';
import windowsHide from './rules/windows-hide.js';
import removeDelivered from './rules/remove-delivered.js';
import attemptResultWrites from './rules/attempt-result-writes.js';
import learningsRoot from './rules/learnings-root.js';
import configuredToolPaths from './rules/configured-tool-paths.js';
import launchEnv from './rules/launch-env.js';
import attemptMarkerReads from './rules/attempt-marker-reads.js';
import launchThroughWorkflows from './rules/launch-through-workflows.js';
import noProviderMerge from './rules/no-provider-merge.js';
import workflowBoundaries from './rules/workflow-boundaries.js';
import windowsTests from './rules/windows-tests.js';
import launcherConformance from './rules/launcher-conformance.js';
import rulesLocate from './rules/rules-locate.js';
import workflowFailureCodes from './rules/workflow-failure-codes.js';
import configLoadOptions from './rules/config-load-options.js';
import toolFacts from './rules/tool-facts.js';
import noLowValueComments from './rules/no-low-value-comments.js';
import suppressionReason from './rules/suppression-reason.js';
import yamlParse from './rules/yaml-parse.js';
import frontmatterParse from './rules/frontmatter-parse.js';
import packageBoundaries from './rules/package-boundaries.js';
import runtimeServe from './rules/runtime-serve.js';
import testSeams from './rules/test-seams.js';
import toolRegistry from './rules/tool-registry.js';
import mockSource from './rules/mock-source.js';
import untrustedFinishGit from './rules/untrusted-finish-git.js';
import gitExitCode from './rules/git-exit-code.js';
import pipedGit from './rules/piped-git.js';
import processReads from './rules/process-reads.js';
import unspawnedChild from './rules/unspawned-child.js';
import signalOwner from './rules/signal-owner.js';
import readlineError from './rules/readline-error.js';
import attemptAbort from './rules/attempt-abort.js';
import attemptReattach from './rules/attempt-reattach.js';
import spawnCommand from './rules/spawn-command.js';
import recursiveReaddir from './rules/recursive-readdir.js';
import regularFileReads from './rules/regular-file-reads.js';
import stepPathWrites from './rules/step-path-writes.js';
import toolFamily from './rules/tool-family-shape.js';
import uncachedEntry from './rules/uncached-entry.js';
import familyFacts from './rules/family-facts.js';
import worktreeRemoval from './rules/worktree-removal.js';
import opencodeMajor from './rules/opencode-major.js';
import shippedToolIds from './rules/shipped-tool-ids.js';
import toolHomeEnv from './rules/tool-home-env.js';

// The anti-slop rules are vendored TypeScript. oxlint imports plugins with plain
// Node, and `npm run lint` runs on Node 20 in CI, which can't import TypeScript:
// load them through the esbuild loader the scripts use.
register('../scripts/typescript-loader.mjs', import.meta.url);

const { antiSlopRules } = await import('./anti-slop/index.ts');

export default definePlugin({
  meta: { name: 'teamai' },
  rules: {
    'config-load-options': configLoadOptions,
    'configured-tool-paths': configuredToolPaths,
    'launch-env': launchEnv,
    'attempt-marker-reads': attemptMarkerReads,
    'launch-through-workflows': launchThroughWorkflows,
    'no-provider-merge': noProviderMerge,
    'workflow-boundaries': workflowBoundaries,
    'windows-tests': windowsTests,
    'launcher-conformance': launcherConformance,
    'rules-locate': rulesLocate,
    'workflow-failure-codes': workflowFailureCodes,
    'home-env': homeEnv,
    'windows-hide': windowsHide,
    'remove-delivered': removeDelivered,
    'attempt-result-writes': attemptResultWrites,
    'learnings-root': learningsRoot,
    'tool-facts': toolFacts,
    'no-low-value-comments': noLowValueComments,
    'suppression-reason': suppressionReason,
    'yaml-parse': yamlParse,
    'frontmatter-parse': frontmatterParse,
    'package-boundaries': packageBoundaries,
    'runtime-serve': runtimeServe,
    'test-seams': testSeams,
    'tool-registry': toolRegistry,
    'mock-source': mockSource,
    'untrusted-finish-git': untrustedFinishGit,
    'git-exit-code': gitExitCode,
    'piped-git': pipedGit,
    'readline-error': readlineError,
    'attempt-abort': attemptAbort,
    'attempt-reattach': attemptReattach,
    'process-reads': processReads,
    'unspawned-child': unspawnedChild,
    'signal-owner': signalOwner,
    'spawn-command': spawnCommand,
    'recursive-readdir': recursiveReaddir,
    'regular-file-reads': regularFileReads,
    'step-path-writes': stepPathWrites,
    'tool-family-shape': toolFamily,
    'uncached-entry': uncachedEntry,
    'family-facts': familyFacts,
    'opencode-major': opencodeMajor,
    'worktree-removal': worktreeRemoval,
    'shipped-tool-ids': shippedToolIds,
    'tool-home-env': toolHomeEnv,
    ...antiSlopRules,
  },
});
