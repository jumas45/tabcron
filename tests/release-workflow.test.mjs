// Plain JavaScript, so the library's type check does not need Node's types.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

describe('release script', () => {
  function run(version, ref) {
    const dir = mkdtempSync(join(tmpdir(), 'tabcron-release-'));
    try {
      const git = (...args) => {
        const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
        if (result.status !== 0) throw new Error(result.stderr);
      };
      git('init', '-q');
      git('commit', '-q', '--allow-empty', '-m', 'x');
      git('-c', 'tag.gpgsign=false', 'tag', '-a', 'v2.0.0', '-m', 'x');
      git('remote', 'add', 'origin', dir);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ version }));
      writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n## [2.1.0] - 2027-01-05\n\n### Added\n- A thing.\n');
      const output = join(dir, 'output');
      writeFileSync(output, '');
      const result = spawnSync(process.execPath, [resolve('scripts/release.mjs'), 'notes.md'], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_REF: ref, GITHUB_OUTPUT: output },
      });
      const ok = result.status === 0;
      return { ok, error: result.stderr, output: readFileSync(output, 'utf8'), notes: ok ? readFileSync(join(dir, 'notes.md'), 'utf8') : '' };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('reads the tags from the remote and hands over the tag and notes', () => {
    expect(run('2.1.0', 'refs/heads/main')).toMatchObject({
      ok: true, output: 'tag=v2.1.0\nprerelease=false\n', notes: '### Added\n- A thing.\n',
    });
  });

  it('fails without handing over a tag when the version is taken or the branch is not main', () => {
    const taken = run('2.0.0', 'refs/heads/main');
    expect(taken).toMatchObject({ ok: false, output: '' });
    expect(taken.error).toMatch(/v2\.0\.0 already exists/);
    const branch = run('2.1.0', 'refs/heads/feature');
    expect(branch).toMatchObject({ ok: false, output: '' });
    expect(branch.error).toMatch(/from main/);
  });
});

describe('release workflow', () => {
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  const publish = release.slice(release.indexOf('\n  publish:'));

  it('starts only by hand and publishes only after the full CI passed', () => {
    expect(release).toMatch(/\non:\n  workflow_dispatch:\n\n/);
    expect(release).toMatch(/\n  verify:\n(    .*\n)*?    needs: check\n    uses: \.\/\.github\/workflows\/ci\.yml\n/);
    expect(publish).toMatch(/\n    needs: verify\n/);
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toMatch(/\n  workflow_call:\n/);
  });

  it('gives write access to the publish job alone and releases the tested commit', () => {
    expect(release.match(/: write/g)).toHaveLength(1);
    expect(publish).toContain('contents: write');
    expect(publish).toContain('--target "$GITHUB_SHA"');
    expect(publish).not.toMatch(/npm |npx /);
  });
});
