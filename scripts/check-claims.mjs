/**
 * Checks that every row of docs/CLAIMS.md points at proof that exists: each named file must be
 * there, and each finding ID or quoted title after it must appear in that file. It also checks
 * that every finding ID in the unreleased and latest changelog sections has a row.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const claims = read('docs/CLAIMS.md');
const problems = [];

const rows = claims
  .split('\n')
  .filter((line) => line.startsWith('| ') && !line.startsWith('| Claim') && !line.startsWith('| :'))
  .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));

for (const [claim, , proof] of rows) {
  const parts = [...(proof ?? '').matchAll(/`([^`]+)`([^`]*)/g)];
  if (parts.length === 0) problems.push(`No proof named for: ${claim}`);
  for (const [, file, rest] of parts) {
    if (!existsSync(join(root, file))) {
      problems.push(`${file} does not exist (claim: ${claim})`);
      continue;
    }
    const text = read(file);
    const markers = [...rest.matchAll(/"([^"]+)"|\b([FGHJ]\d{2})\b/g)].map((m) => m[1] ?? m[2]);
    if (markers.length === 0) problems.push(`Name a test in ${file} (claim: ${claim})`);
    for (const marker of markers) {
      if (!text.includes(marker)) problems.push(`"${marker}" is not in ${file} (claim: ${claim})`);
    }
  }
}

const recent = read('CHANGELOG.md').split(/^## \[/m).slice(1, 3).join('');
for (const id of new Set(recent.match(/\b[FGHJ]\d{2}\b/g) ?? [])) {
  if (!claims.includes(id)) problems.push(`CHANGELOG lists ${id} as fixed, but docs/CLAIMS.md has no row for it`);
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`ok: ${rows.length} claims point at existing proof`);
