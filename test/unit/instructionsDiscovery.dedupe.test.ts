// test/unit/instructionsDiscovery.dedupe.test.ts
//
// Phase 2 / P2-D acceptance: endorsement, suppression and scope.
//
// The table that matters is the endorsement one, because it encodes principle P2:
//
//   directive   the user's own wording states a standing preference;
//   correction  the user turn rejects or narrows the assistant turn before it;
//   repetition  the same wording appears in **two independent sessions**.
//
// A bare "ok" is none of the three. And a rule the user already wrote in an
// instruction file is never proposed again — it is reported as `already-present`,
// naming the file, so `Manage AI Instructions` cannot nag about settled ground.

import * as assert from 'assert';

import { candidateId, runDiscovery, serialiseCandidates } from '../../src/instructions/discovery';
import { buildSuppressionIndex, normaliseRuleText, NEAR_DUPLICATE_THRESHOLD } from '../../src/instructions/ruleKey';
import type { Session } from '../../src/types/index';
import { assistant, memorySource, session, user } from './support/discoveryFixtures';

/** The instruction file the fixtures pretend the user already wrote. */
const EXISTING_FILE = 'C:/ws/.github/copilot-instructions.md';

/** Runs the scan with a suppression index built from `existing`. */
async function scan(sessions: readonly Session[], existing: readonly string[] = []) {
    const index = buildSuppressionIndex(existing.map((wording, position) => ({
        id: `existing_${position}`,
        tokenKey: `k${position}`,
        normalised: normaliseRuleText(wording),
        files: [EXISTING_FILE],
    })));
    const result = await runDiscovery({
        source: memorySource(sessions),
        existing: existing.length > 0 ? index : undefined,
        llm: { enabled: false },
        now: () => 0,
    });
    return result;
}

suite('instructionsDiscovery.dedupe — endorsement table', () => {
    test('a direct statement is a `directive`, and the matched rule is stored', async () => {
        const result = await scan([session('s1', [user('m1', 'From now on, always use pnpm.')])]);
        const candidate = result.candidates[0];
        assert.strictEqual(candidate.confidence.evidenceType, 'directive');
        assert.strictEqual(candidate.endorsementRule, 'directive:from-now-on');
        assert.deepStrictEqual(candidate.signals, ['always', 'from-now-on']);
        assert.strictEqual(candidate.evidenceSessions, 1);
        assert.strictEqual(candidate.evidence[0].matchedRule, 'directive:from-now-on');
    });

    test('rejecting the assistant turn before it is a `correction`', async () => {
        const result = await scan([session('s1', [
            assistant('m1', 'I will use npm install for the dependency.'),
            user('m2', 'No, always use pnpm instead of npm.'),
        ])]);
        const candidate = result.candidates[0];
        assert.strictEqual(candidate.confidence.evidenceType, 'correction');
        assert.strictEqual(candidate.endorsementRule, 'correction:rejects-previous-assistant-turn');
        assert.strictEqual(candidate.evidence[0].matchedRule, 'correction:rejects-previous-assistant-turn');
        assert.ok(
            candidate.confidence.value > 0.6,
            'a correction outranks a bare directive of the same wording',
        );
    });

    test('a directive that does not reject the assistant turn stays a `directive`', async () => {
        const result = await scan([session('s1', [
            assistant('m1', 'I used npm.'),
            user('m2', 'Always use pnpm in this repo.'),
        ])]);
        assert.strictEqual(result.candidates[0].confidence.evidenceType, 'directive');
    });

    test('a bare acknowledgement is neither a directive nor a correction', async () => {
        const result = await scan([session('s1', [
            assistant('m1', 'You should always use pnpm instead of npm.'),
            user('m2', 'sounds good, thanks'),
        ])]);
        assert.deepStrictEqual(result.candidates, []);
    });

    test('the same wording in two independent sessions is a `repetition`', async () => {
        const bodies = [
            session('s1', [user('m1', 'Always use pnpm instead of npm.')]),
            session('s2', [user('m1', 'Always use pnpm instead of npm.')]),
        ];
        const single = await scan([bodies[0]]);
        const repeated = await scan(bodies);

        assert.strictEqual(repeated.candidates.length, 1, 'one rule with two pieces of evidence');
        const candidate = repeated.candidates[0];
        assert.strictEqual(candidate.confidence.evidenceType, 'repetition');
        assert.strictEqual(candidate.endorsementRule, 'repetition:independent-sessions');
        assert.strictEqual(candidate.evidenceSessions, 2);
        assert.strictEqual(candidate.evidence.length, 2);
        assert.deepStrictEqual(candidate.evidence.map(ref => ref.sessionId), ['s1', 's2']);
        assert.ok(
            candidate.confidence.value > single.candidates[0].confidence.value,
            'repetition must outrank a single directive',
        );
    });

    test('two quotes of the same wording inside one session are not a repetition', async () => {
        const result = await scan([session('s1', [
            user('m1', 'Always use pnpm instead of npm.'),
            user('m2', 'Always use pnpm instead of npm.'),
        ])]);
        assert.strictEqual(result.candidates.length, 1);
        assert.strictEqual(result.candidates[0].evidence.length, 2);
        assert.strictEqual(result.candidates[0].evidenceSessions, 1);
        assert.notStrictEqual(result.candidates[0].confidence.evidenceType, 'repetition');
    });

    test('the candidate id is stable for the same wording and differs for a different one', () => {
        assert.strictEqual(candidateId('Always use pnpm.'), candidateId('always use pnpm'));
        assert.notStrictEqual(candidateId('Always use pnpm.'), candidateId('Always use yarn.'));
    });
});

suite('instructionsDiscovery.dedupe — suppression against what already exists', () => {
    test('a rule the user already wrote is reported `already-present`, naming the file', async () => {
        const result = await scan(
            [session('s1', [user('m1', 'Always run the full test suite before opening a pull request.')])],
            ['Always run the full test suite before opening a pull request.'],
        );

        const candidate = result.candidates[0];
        assert.strictEqual(candidate.status, 'already-present');
        assert.strictEqual(candidate.suppressedBy?.match, 'exact');
        assert.deepStrictEqual(candidate.suppressedBy?.files, [EXISTING_FILE]);
        assert.deepStrictEqual(result.alreadyPresentIds, [candidate.id]);
    });

    test('punctuation and spacing do not defeat suppression', async () => {
        const result = await scan(
            [session('s1', [user('m1', 'always run the full test suite, before opening a pull request')])],
            ['- Always run the full test suite before opening a pull request.'],
        );
        assert.strictEqual(result.candidates[0].status, 'already-present');
    });

    test('a near-duplicate is suppressed, with its overlap figure', async () => {
        const result = await scan(
            [session('s1', [user('m1', 'Always run the full test suite before opening a pull request now.')])],
            ['Always run the full test suite before opening a pull request.'],
        );
        const candidate = result.candidates[0];
        assert.strictEqual(candidate.status, 'already-present');
        assert.strictEqual(candidate.suppressedBy?.match, 'near');
        assert.ok((candidate.suppressedBy?.similarity ?? 0) >= NEAR_DUPLICATE_THRESHOLD);
        assert.deepStrictEqual(candidate.suppressedBy?.files, [EXISTING_FILE]);
    });

    test('a genuinely different rule is not suppressed', async () => {
        const result = await scan(
            [session('s1', [user('m1', 'Never commit directly to main.')])],
            ['Always run the full test suite before opening a pull request.'],
        );
        assert.strictEqual(result.candidates[0].status, 'proposed');
        assert.strictEqual(result.candidates[0].suppressedBy, undefined);
        assert.deepStrictEqual(result.alreadyPresentIds, []);
    });

    test('a suppression index lookup is exact first, then the closest near match', () => {
        const index = buildSuppressionIndex([
            { id: 'existing_a', tokenKey: 'a', normalised: normaliseRuleText('Always use pnpm in this repo.'), files: ['f1'] },
            { id: 'existing_b', tokenKey: 'b', normalised: normaliseRuleText('Always use pnpm for installs.'), files: ['f2'] },
        ]);

        assert.strictEqual(index.lookup('always use pnpm, in this repo')?.match, 'exact');
        assert.deepStrictEqual(index.lookup('always use pnpm in this repo')?.entry.files, ['f1']);
        assert.strictEqual(index.lookup('Never use tabs anywhere') , null);
        assert.deepStrictEqual(index.ids, ['existing_a', 'existing_b']);
        assert.deepStrictEqual(index.normalised, [
            normaliseRuleText('Always use pnpm for installs.'),
            normaliseRuleText('Always use pnpm in this repo.'),
        ]);
    });
});

suite('instructionsDiscovery.dedupe — scope separation', () => {
    test('the same wording in two workspaces keeps both associations and stays one candidate', async () => {
        const bodies = [
            session('s1', [user('m1', 'Always use pnpm in this repo.')], { workspacePath: 'C:/a' }),
            session('s2', [user('m1', 'Always use pnpm in this repo.')], { workspacePath: 'C:/b' }),
        ];
        const result = await scan(bodies);

        assert.strictEqual(result.candidates.length, 1);
        assert.deepStrictEqual(result.candidates[0].workspacePaths, ['C:/a', 'C:/b']);
        assert.strictEqual(result.candidates[0].scope, 'workspace');
        assert.strictEqual(result.candidates[0].evidenceSessions, 2);
    });

    test('a workspace-agnostic rule stays global even when it was said in a workspace', async () => {
        const result = await scan([
            session('s1', [user('m1', 'Always write a test for new behaviour.')], { workspacePath: 'C:/a' }),
        ]);
        assert.strictEqual(result.candidates[0].scope, 'global');
        assert.deepStrictEqual(result.candidates[0].workspacePaths, ['C:/a']);
    });

    test('global and workspace rules for the same wording are separate candidates', async () => {
        const result = await scan([
            session('s1', [user('m1', 'Prefer small modules over large files.')]),
            session('s2', [user('m1', 'Prefer small modules over large files in this repo.')]),
        ]);
        const scopes = result.candidates.map(candidate => candidate.scope).sort();
        assert.deepStrictEqual(scopes, ['global', 'workspace']);
    });

    test('a scan with no suppression index proposes everything it finds', async () => {
        const result = await scan([session('s1', [user('m1', 'Always use pnpm.')])]);
        assert.strictEqual(result.candidates[0].status, 'proposed');
        assert.ok(serialiseCandidates(result.candidates).includes('"status": "proposed"'));
    });
});

