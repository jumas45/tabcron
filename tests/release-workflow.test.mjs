// Plain JavaScript, so the library's type check does not need Node's types.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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
  // Without comment lines, so a comment can neither satisfy nor break a check.
  const release = readFileSync('.github/workflows/release.yml', 'utf8').replace(/^ *#.*\n/gm, '');
  /** The text of one job, up to the next job. */
  const job = (name) => {
    const start = release.indexOf(`\n  ${name}:\n`);
    if (start < 0) return '';
    const rest = release.slice(start + 1);
    const end = rest.search(/\n  [\w-]+:\n/);
    return end < 0 ? rest : rest.slice(0, end + 1);
  };

  it('starts only by hand and releases only after the full CI passed', () => {
    expect(release).toMatch(/\non:\n  workflow_dispatch:\n\n/);
    expect(job('verify')).toMatch(/\n    needs: check\n    uses: \.\/\.github\/workflows\/ci\.yml\n/);
    expect(job('pack')).toMatch(/\n    needs: verify\n/);
    expect(job('publish')).toMatch(/\n    needs: pack\n/);
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toMatch(/\n  workflow_call:\n/);
  });

  it('gives write access to the publish job alone and releases the tested commit', () => {
    expect(release.match(/contents: write/g)).toHaveLength(1);
    expect(job('publish')).toContain('contents: write');
    expect(job('publish')).toContain('--target "$GITHUB_SHA"');
    expect(job('publish')).not.toMatch(/npm |npx /);
  });

  it('publishes to npm only after the tag and release exist', () => {
    expect(job('npm')).toMatch(/\n    needs: publish\n/);
    expect(job('npm')).toContain('npm publish');
    expect(release.match(/npm publish/g)).toHaveLength(1);
  });

  it('has exactly the expected jobs, none of which can skip a failed check', () => {
    const names = [...release.slice(release.indexOf('\njobs:\n')).matchAll(/\n  ([\w-]+):\n/g)].map((m) => m[1]);
    expect(names).toEqual(['check', 'verify', 'pack', 'publish', 'npm']);
    expect(release).not.toMatch(/\n\s+(- )?(if|continue-on-error):/);
  });

  it('lets only the npm job sign in to npm, and runs no project or dependency code there', () => {
    expect(release).toMatch(/\npermissions:\n  contents: read\n\n/);
    expect(release.match(/permissions:|id-token|write/g)).toEqual(['permissions:', 'permissions:', 'write', 'permissions:', 'id-token', 'write']);
    expect(job('npm')).toMatch(/\n    permissions:\n      id-token: write\n    steps:/);
    // Pinned to exact commits, because these run where npm sign-in is possible.
    const uses = [...job('npm').matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses).toHaveLength(2);
    expect(uses[0]).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/);
    expect(uses[1]).toMatch(/^actions\/download-artifact@[0-9a-f]{40}$/);
    expect(job('npm').match(/run:/g)).toHaveLength(1);
    expect(job('npm').match(/\bnpm (?!job)[a-z]+/g)).toEqual(['npm view', 'npm publish']);
    expect(job('npm')).not.toMatch(/npx|\bnode [^-]|\btar\b/);
  });

  it('uses a Node.js version whose npm supports trusted publishing', () => {
    expect(Number(/node-version: (\d+)/.exec(job('npm'))?.[1])).toBeGreaterThanOrEqual(24);
  });

  it('hands over the package under one name, for as long as GitHub allows a re-run', () => {
    const name = (text) => /\n          name: (\S+)\n/.exec(text)?.[1];
    expect(name(job('pack'))).toBe('npm-package');
    expect(name(job('npm'))).toBe('npm-package');
    expect(job('pack')).toContain('retention-days: 30');
  });

  it('stores no npm token', () => {
    expect(job('npm')).not.toBe('');
    expect(release).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN/);
  });

  it('passes the prerelease result on to the npm job', () => {
    expect(job('publish')).toContain('prerelease: ${{ steps.plan.outputs.prerelease }}');
    expect(job('npm')).toContain('PRERELEASE: ${{ needs.publish.outputs.prerelease }}');
  });

  describe('npm publish step', () => {
    const script = (/\n        run: \|\n((?:          .*\n|\n)+)/.exec(`${job('npm')}\n`)?.[1] ?? 'exit 99\n').replace(/^ {10}/gm, '');
    const integrity = `sha512-${createHash('sha512').update('package').digest('base64')}`;

    /** Runs the workflow's real script with a stand-in for npm that records its arguments. */
    function runStep({ prerelease = 'false', published = '', files = ['tabcron-2.1.0.tgz'] } = {}) {
      const dir = mkdtempSync(join(tmpdir(), 'tabcron-npm-'));
      try {
        for (const file of files) writeFileSync(join(dir, file), 'package');
        writeFileSync(join(dir, 'npm'), '#!/bin/bash\nif [ "$1" = view ]; then\n  [ -n "$PUBLISHED" ] && echo "$PUBLISHED" && exit 0\n  exit 1\nfi\necho "$@" >> calls\n', { mode: 0o755 });
        // The flags GitHub uses for "shell: bash".
        const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
          cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PRERELEASE: prerelease, PUBLISHED: published },
        });
        const calls = join(dir, 'calls');
        return { ok: result.status === 0, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('publishes a stable version as latest', () => {
      expect(runStep()).toEqual({ ok: true, calls: 'publish ./tabcron-2.1.0.tgz --ignore-scripts --tag latest\n' });
    });

    it('keeps a prerelease away from the latest tag', () => {
      expect(runStep({ prerelease: 'true', files: ['tabcron-2.1.0-beta.1.tgz'] }))
        .toEqual({ ok: true, calls: 'publish ./tabcron-2.1.0-beta.1.tgz --ignore-scripts --tag next\n' });
    });

    it('publishes nothing when it does not know whether this is a prerelease', () => {
      expect(runStep({ prerelease: '' })).toEqual({ ok: false, calls: '' });
    });

    it('succeeds on a re-run when npm already has this exact package', () => {
      expect(runStep({ published: integrity })).toEqual({ ok: true, calls: '' });
    });

    it('fails when npm has a different package under this version', () => {
      expect(runStep({ published: 'sha512-other' })).toEqual({ ok: false, calls: '' });
    });

    it('fails unless there is exactly one package', () => {
      expect(runStep({ files: [] })).toEqual({ ok: false, calls: '' });
      expect(runStep({ files: ['tabcron-2.1.0.tgz', 'tabcron-2.2.0.tgz'] })).toEqual({ ok: false, calls: '' });
    });
  });
});
