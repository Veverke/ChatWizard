/**
 * test/unit/pullRequestExtractor.test.ts
 *
 * Unit tests for the pull-request identification pass behind the reader's
 * `Pull Requests` entity type: full PR URLs on every supported platform,
 * bare `PR #123` mentions resolved against a repository, and the repo-hint /
 * URL builders that turn a mention into a clickable platform link.
 */

import * as assert from 'assert';
import {
    buildPullRequestUrl,
    extractPullRequests,
    MAX_PULL_REQUESTS,
    parsePullRequestUrl,
    parseRepoHint,
} from '../../src/analytics/pullRequestExtractor';

suite('pullRequestExtractor', () => {
    suite('parsePullRequestUrl', () => {
        test('recognises a GitHub pull request', () => {
            assert.deepStrictEqual(
                parsePullRequestUrl('https://github.com/Veverke/ChatWizard/pull/42'),
                {
                    number: 42,
                    repo: 'Veverke/ChatWizard',
                    host: 'github.com',
                    url: 'https://github.com/Veverke/ChatWizard/pull/42',
                },
            );
        });

        test('canonicalises the URL to the PR itself', () => {
            const parsed = parsePullRequestUrl(
                'https://github.com/o/r/pull/7/files?diff=split#issuecomment-1',
            );
            assert.strictEqual(parsed?.number, 7);
            assert.strictEqual(parsed?.url, 'https://github.com/o/r/pull/7');
        });

        test('trims sentence punctuation that trails the URL', () => {
            assert.strictEqual(
                parsePullRequestUrl('https://github.com/o/r/pull/7.')?.url,
                'https://github.com/o/r/pull/7',
            );
            assert.strictEqual(
                parsePullRequestUrl('(https://github.com/o/r/pull/8)')?.url,
                'https://github.com/o/r/pull/8',
            );
        });

        test('recognises a GitHub Enterprise host', () => {
            const parsed = parsePullRequestUrl('https://ghe.acme.com/team/service/pull/12');
            assert.strictEqual(parsed?.host, 'ghe.acme.com');
            assert.strictEqual(parsed?.repo, 'team/service');
            assert.strictEqual(parsed?.number, 12);
        });

        test('recognises a GitLab merge request, keeping the group path', () => {
            assert.deepStrictEqual(
                parsePullRequestUrl('https://gitlab.com/group/sub/repo/-/merge_requests/5'),
                {
                    number: 5,
                    repo: 'group/sub/repo',
                    host: 'gitlab.com',
                    url: 'https://gitlab.com/group/sub/repo/-/merge_requests/5',
                },
            );
        });

        test('recognises a legacy GitLab merge request path', () => {
            const parsed = parsePullRequestUrl('https://gitlab.com/group/repo/merge_requests/6');
            assert.strictEqual(parsed?.repo, 'group/repo');
            assert.strictEqual(parsed?.number, 6);
        });

        test('recognises a Bitbucket pull request', () => {
            const parsed = parsePullRequestUrl('https://bitbucket.org/team/repo/pull-requests/9');
            assert.strictEqual(parsed?.repo, 'team/repo');
            assert.strictEqual(parsed?.number, 9);
        });

        test('recognises an Azure DevOps pull request', () => {
            const parsed = parsePullRequestUrl(
                'https://dev.azure.com/org/Project/_git/repo/pullrequest/11',
            );
            assert.strictEqual(parsed?.number, 11);
            assert.strictEqual(parsed?.repo, 'Project/repo');
            assert.strictEqual(parsed?.host, 'dev.azure.com');
        });

        test('ignores URLs that are not pull requests', () => {
            assert.strictEqual(parsePullRequestUrl('https://github.com/o/r/issues/12'), undefined);
            assert.strictEqual(parsePullRequestUrl('https://github.com/o/r/commit/abcdef'), undefined);
            assert.strictEqual(parsePullRequestUrl('https://example.com/pull/3'), undefined);
            assert.strictEqual(parsePullRequestUrl('not a url'), undefined);
        });
    });

    suite('parseRepoHint', () => {
        test('reads a bare owner/repo hint', () => {
            assert.deepStrictEqual(parseRepoHint('Veverke/ChatWizard'), { repo: 'Veverke/ChatWizard' });
        });

        test('reads an https remote and drops the .git suffix', () => {
            assert.deepStrictEqual(
                parseRepoHint('https://github.com/Veverke/ChatWizard.git'),
                { host: 'github.com', repo: 'Veverke/ChatWizard' },
            );
        });

        test('reads an scp-style SSH remote', () => {
            assert.deepStrictEqual(
                parseRepoHint('git@github.com:Veverke/ChatWizard.git'),
                { host: 'github.com', repo: 'Veverke/ChatWizard' },
            );
        });

        test('returns nothing for empty or missing values', () => {
            assert.strictEqual(parseRepoHint(undefined), undefined);
            assert.strictEqual(parseRepoHint(null), undefined);
            assert.strictEqual(parseRepoHint('   '), undefined);
        });
    });

    suite('buildPullRequestUrl', () => {
        test('builds a GitHub URL and defaults a host-less hint to GitHub', () => {
            assert.strictEqual(
                buildPullRequestUrl({ repo: 'o/r' }, 3),
                'https://github.com/o/r/pull/3',
            );
        });

        test('builds a GitLab merge-request URL', () => {
            assert.strictEqual(
                buildPullRequestUrl({ host: 'gitlab.com', repo: 'g/r' }, 4),
                'https://gitlab.com/g/r/-/merge_requests/4',
            );
        });

        test('builds a Bitbucket URL', () => {
            assert.strictEqual(
                buildPullRequestUrl({ host: 'bitbucket.org', repo: 't/r' }, 5),
                'https://bitbucket.org/t/r/pull-requests/5',
            );
        });

        test('refuses to invent an Azure DevOps URL', () => {
            assert.strictEqual(
                buildPullRequestUrl({ host: 'dev.azure.com', repo: 'Project/repo' }, 6),
                undefined,
            );
        });

        test('returns nothing without a repository or a number', () => {
            assert.strictEqual(buildPullRequestUrl(undefined, 1), undefined);
            assert.strictEqual(buildPullRequestUrl({ repo: '' }, 1), undefined);
            assert.strictEqual(buildPullRequestUrl({ repo: 'o/r' }, 0), undefined);
        });
    });

    suite('extractPullRequests', () => {
        test('returns nothing for empty input', () => {
            assert.deepStrictEqual(extractPullRequests(''), []);
            assert.deepStrictEqual(extractPullRequests(undefined as unknown as string), []);
        });

        test('collects every PR URL in the text', () => {
            const text = 'Opened https://github.com/o/r/pull/3 and then https://github.com/o/r/pull/4.';
            const result = extractPullRequests(text);
            assert.deepStrictEqual(result.map(pr => pr.number), [3, 4]);
            assert.ok(result.every(pr => pr.url?.startsWith('https://github.com/o/r/pull/')));
        });

        test('resolves a bare `PR #123` against a host-less repository hint', () => {
            const result = extractPullRequests('Merged PR #123 yesterday.', { repo: 'o/r' });
            assert.deepStrictEqual(result, [{
                number: 123,
                repo: 'o/r',
                host: 'github.com',
                url: 'https://github.com/o/r/pull/123',
            }]);
        });

        test('resolves a bare mention on GitLab to a merge request', () => {
            const result = extractPullRequests('See PR #7.', { host: 'gitlab.com', repo: 'g/r' });
            assert.strictEqual(result[0]?.url, 'https://gitlab.com/g/r/-/merge_requests/7');
            assert.strictEqual(result[0]?.host, 'gitlab.com');
        });

        test('recognises `pull request #7` and `PR: #8` spellings', () => {
            const result = extractPullRequests('The pull request #7 and PR: #8 are open.', { repo: 'o/r' });
            assert.deepStrictEqual(result.map(pr => pr.number), [7, 8]);
        });

        test('lists a bare mention without a link when the repository is unknown', () => {
            const result = extractPullRequests('Opened PR #12.');
            assert.strictEqual(result.length, 1);
            assert.strictEqual(result[0].number, 12);
            assert.strictEqual(result[0].url, undefined);
            assert.strictEqual(result[0].repo, undefined);
        });

        test('resolves bare mentions from a PR URL found in the same text', () => {
            const text = 'Pushed https://github.com/o/r/pull/50 and linked PR #51 as a follow-up.';
            const result = extractPullRequests(text);
            assert.deepStrictEqual(result.map(pr => pr.number), [50, 51]);
            assert.strictEqual(result[1].url, 'https://github.com/o/r/pull/51');
        });

        test('keeps one entry when a URL and a bare mention name the same PR', () => {
            const text = 'Opened PR #12 — https://github.com/o/r/pull/12';
            const result = extractPullRequests(text, { repo: 'o/r' });
            assert.strictEqual(result.length, 1);
            assert.strictEqual(result[0].url, 'https://github.com/o/r/pull/12');
        });

        test('de-duplicates the same PR URL mentioned twice', () => {
            const url = 'https://github.com/o/r/pull/9';
            assert.strictEqual(extractPullRequests(`${url} and again ${url}`).length, 1);
        });

        test('ignores issue URLs and prose numbers that are not PRs', () => {
            const text = 'See https://github.com/o/r/issues/5 and 12 open issues.';
            assert.deepStrictEqual(extractPullRequests(text, { repo: 'o/r' }), []);
        });

        test('sorts by PR number and caps the list', () => {
            const many = Array.from(
                { length: MAX_PULL_REQUESTS + 10 },
                (_, i) => `https://github.com/o/r/pull/${i + 1}`,
            ).join(' ');
            const result = extractPullRequests(many);
            assert.strictEqual(result.length, MAX_PULL_REQUESTS);
            assert.deepStrictEqual(
                result.slice(0, 3).map(pr => pr.number),
                [1, 2, 3],
            );
        });
    });
});
