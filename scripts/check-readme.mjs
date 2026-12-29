/**
 * Proves the README code samples work for someone who installs the package.
 *
 * 1. Packs the library and installs the tarball into an empty project.
 * 2. Type-checks every `ts` sample in README.md against that install.
 * 3. Runs the Quick Start samples in Chromium (all three engines with `--all-browsers`) and waits for the job events they promise.
 *
 * Pass `--keep` to keep the temporary project.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, firefox, webkit } from '@playwright/test';
import { createServer } from 'vite';

const root = resolve(import.meta.dirname, '..');
const app = mkdtempSync(join(tmpdir(), 'tabcron-readme-'));
const npm = (args, cwd) => execFileSync('npm', args, { cwd, encoding: 'utf8' });

const samples = [...readFileSync(join(root, 'README.md'), 'utf8').matchAll(/^```ts\n(.*?)^```/gms)].map(
  (m) => m[1]
);
const find = (label, text) => {
  const hits = samples.filter((s) => s.includes(text));
  if (hits.length !== 1) throw new Error(`Expected one "${label}" sample in README.md, found ${hits.length}.`);
  return hits[0];
};

let server;
let browser;
try {
  // `npm pack` runs the build first and prints the tarball name last.
  const filename = npm(['pack', '--pack-destination', app], root).trim().split('\n').at(-1);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  npm(['install', '--no-audit', '--no-fund', join(app, filename)], app);

  // --- Type-check every sample. Names the samples leave to the reader are declared here. ---
  writeFileSync(
    join(app, 'ambient.d.ts'),
    `declare const client: import('tabcron').TabCronClient;
declare const ssoDerivedSecret: string;
declare const nextQuarterSecret: string;
declare const telemetry: Record<'warn' | 'error' | 'gauge' | 'increment', (name: string, data?: unknown) => void>;
`
  );
  samples.forEach((code, i) => writeFileSync(join(app, `sample-${i}.ts`), `${code}\nexport {};\n`));
  writeFileSync(
    join(app, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true,
        lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: [],
      },
      include: ['*.ts'],
    })
  );
  try {
    execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', app], { encoding: 'utf8' });
  } catch (err) {
    throw new Error(`README samples do not type-check:\n${err.stdout}`);
  }
  console.log(`ok: ${samples.length} README samples type-check against ${filename}`);

  // --- Run the Quick Start exactly as written. ---
  writeFileSync(join(app, 'scheduler.worker.ts'), find('scheduler.worker.ts', '// scheduler.worker.ts'));
  writeFileSync(join(app, 'main.ts'), find('main.ts', "new URL('./scheduler.worker.ts'"));
  writeFileSync(join(app, 'direct.ts'), find('direct mode', "namespace: 'embedded'"));
  for (const page of ['main', 'direct']) {
    writeFileSync(join(app, `${page}.html`), `<!doctype html><script type="module" src="/${page}.ts"></script>`);
  }

  server = await createServer({
    root: app,
    configFile: false,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    // Bundle these up front. Vite would otherwise find them mid-load and reload the page.
    optimizeDeps: { include: ['tabcron', 'tabcron/worker'] },
  });
  await server.listen();
  const { port } = server.httpServer.address();
  const systemChrome = '/usr/bin/google-chrome';

  const expectations = {
    main: async (page) =>
      page.waitForEvent('console', {
        // Read the logged object: engines disagree on how to print one as text.
        predicate: async (m) =>
          m.text().startsWith('[TabCron]') && (await m.args()[1]?.jsonValue())?.type === 'job:updated',
        timeout: 15_000,
      }),
    direct: async (page) =>
      page.waitForEvent('console', { predicate: (m) => /^Run .* \(attempt 1\)/.test(m.text()), timeout: 25_000 }),
  };
  const engines = process.argv.includes('--all-browsers') ? [chromium, firefox, webkit] : [chromium];
  for (const engine of engines) {
    const useSystem = engine === chromium && existsSync(systemChrome);
    browser = await engine.launch(useSystem ? { executablePath: systemChrome } : {});
    for (const [name, expected] of Object.entries(expectations)) {
      const page = await browser.newPage();
      const errors = [];
      const log = [];
      page.on('console', (m) => log.push(m.text()));
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('console', (m) => m.type() === 'error' && !m.text().includes('favicon') && errors.push(m.text()));
      try {
        await Promise.all([expected(page), page.goto(`http://127.0.0.1:${port}/${name}.html`)]);
      } catch (err) {
        throw new Error(`Quick Start "${name}" did not work in ${engine.name()}: ${[err.message, ...errors, 'Console:', ...log].join('\n')}`);
      }
      // A missing favicon is the only request these pages may fail.
      const real = errors.filter((e) => !e.includes('404'));
      if (real.length > 0) throw new Error(`Quick Start "${name}" logged errors:\n${real.join('\n')}`);
      console.log(`ok: Quick Start "${name}" runs in ${engine.name()}`);
    }
    await browser.close();
  }
} finally {
  await browser?.close();
  await server?.close();
  if (!process.argv.includes('--keep')) rmSync(app, { recursive: true, force: true });
}
