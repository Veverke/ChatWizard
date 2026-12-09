// src/discussionBot/index.ts
//
// Barrel export for the Discussions engine — the single import surface every
// later phase (and the future `packages/discussion-engine`) uses:
//
//     import { loadConfig, loadRegistry, slugify } from '../src/discussionBot';
//
// Phase 0 exports the contracts, the config loader, the frontmatter codec and
// the registry store; Phase 1 adds the documentation analyzer; Phase 2 adds the
// topic selection engine; Phase 3 adds the E2E gate, its screenshot capture and
// the PNG asset collector; Phase 4 adds the deterministic article generator, the
// LLM providers and the article validator; Phase 5 adds the PR publisher that
// turns a draft into a branch and a reviewable pull request; Phase 6 adds the
// GraphQL client and the Discussion publisher that runs after the merge. Phase 7
// adds the analytics collector that feeds published engagement back into the
// next ranking.
//
// Nothing here imports `vscode`, so the extension bundle never reaches this
// folder (`npm run bundle` size is an invariant, see the work plan).

export * from './types';
export * from './config';
export * from './markdown';
export * from './registry';
export * from './docAnalyzer';
export * from './topicSelector';
export * from './screenCapture';
export * from './scenarioGate';
export * from './screenshotCollector';
export * from './articleGenerator';
export * from './articleValidator';
export * from './llmProviders';
export * from './prPublisher';
export * from './githubClient';
export * from './publisher';
export * from './analytics';

