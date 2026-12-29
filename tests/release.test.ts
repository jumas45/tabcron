import { describe, it, expect } from 'vitest';
import { planRelease, type ReleaseInput } from '../scripts/release.mjs';

const input = (over: Partial<ReleaseInput> = {}): ReleaseInput => ({
  version: '2.1.0',
  lockVersion: '2.1.0',
  existingTags: ['v2.0.0', 'v1.0.1'],
  changelog: [
    '# Changelog', '', '## [Unreleased]', '',
    '## [2.1.0] - 2027-01-05', '', '### Added', '- A thing.', '',
    '## [2.0.0] - 2026-12-29', '', '- Old.', '',
    '[Unreleased]: https://example.com', '',
  ].join('\n'),
  ...over,
});
const withChangelog = (from: string, to: string) => {
  const changelog = input().changelog;
  expect(changelog).toContain(from);
  return input({ changelog: changelog.replace(from, to) });
};

describe('release checks', () => {
  it('takes the notes of exactly this version', () => {
    expect(planRelease(input())).toEqual({ tag: 'v2.1.0', prerelease: false, notes: '### Added\n- A thing.' });
  });

  it('takes the notes of the oldest version without the link list', () => {
    const only = withChangelog('## [2.0.0] - 2026-12-29\n\n- Old.\n\n', '');
    expect(planRelease(only).notes).toBe('### Added\n- A thing.');
  });

  it('never releases a version that already exists', () => {
    expect(() => planRelease(input({ existingTags: ['v2.1.0'] }))).toThrow(/already exists/);
  });

  it('refuses a version that is not newer than the last release', () => {
    expect(() => planRelease(input({ existingTags: ['v2.10.0'] }))).toThrow(/not newer than v2\.10\.0/);
  });

  it('marks and orders prereleases', () => {
    const beta = { ...withChangelog('## [2.1.0]', '## [2.1.0-beta.1]'), version: '2.1.0-beta.1', lockVersion: '2.1.0-beta.1' };
    expect(planRelease(beta)).toMatchObject({ tag: 'v2.1.0-beta.1', prerelease: true });
    expect(planRelease(input({ existingTags: ['v2.1.0-beta.1'] })).tag).toBe('v2.1.0');
    expect(() => planRelease({ ...beta, existingTags: ['v2.1.0'] })).toThrow(/not newer/);
  });

  it('refuses a missing, undated or empty changelog section', () => {
    expect(() => planRelease(withChangelog('## [2.1.0] - 2027-01-05', '## [2.2.0] - 2027-01-05'))).toThrow(/no section/i);
    expect(() => planRelease(withChangelog(' - 2027-01-05', ''))).toThrow(/no section/i);
    expect(() => planRelease(withChangelog('### Added\n- A thing.', ''))).toThrow(/empty/i);
  });

  it('refuses to leave unreleased entries behind', () => {
    expect(() => planRelease(withChangelog('## [Unreleased]\n', '## [Unreleased]\n\n### Fixed\n- Forgotten.\n'))).toThrow(/Unreleased/);
  });

  it('refuses a malformed version or a lock file that disagrees', () => {
    for (const version of ['2.1', 'v2.1.0', '2.1.0; echo hi', '']) {
      expect(() => planRelease(input({ version, lockVersion: version }))).toThrow(/version/i);
    }
    expect(() => planRelease(input({ lockVersion: '2.0.0' }))).toThrow(/package-lock/);
  });
});
