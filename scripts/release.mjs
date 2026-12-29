/**
 * Decides whether the version in package.json may be released, and prepares
 * its notes. Creates nothing itself: .github/workflows/release.yml does that.
 *
 * Usage: node scripts/release.mjs <notes-file>
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parse(version) {
  const match = VERSION.exec(version);
  if (!match) return null;
  return { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? [] };
}

/** Semantic Versioning order: negative when `a` is older than `b`. */
function compare(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  }
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === y) continue;
    const [xIsNumber, yIsNumber] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xIsNumber && yIsNumber) return Number(x) - Number(y);
    if (xIsNumber !== yIsNumber) return xIsNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

/** The text under the first heading that starts with `heading`, or null. */
function section(changelog, heading) {
  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.startsWith(heading));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^## \[/.test(line) || /^\[[^\]]+\]: /.test(line));
  return { title: lines[start], body: rest.slice(0, end < 0 ? undefined : end).join('\n').trim() };
}

export function planRelease({ version, lockVersion, existingTags, changelog }) {
  const wanted = parse(version);
  if (!wanted) throw new Error(`"${version}" is not a valid version. Use a form like 2.1.0.`);
  if (lockVersion !== version) {
    throw new Error(`package.json says ${version} but package-lock.json says ${lockVersion}. Run npm install and commit both.`);
  }
  const tag = `v${version}`;
  if (existingTags.includes(tag)) {
    throw new Error(`${tag} already exists. Raise the version in package.json to make a new release.`);
  }
  for (const existing of existingTags) {
    const other = existing.startsWith('v') ? parse(existing.slice(1)) : null;
    if (other && compare(wanted, other) <= 0) throw new Error(`${tag} is not newer than ${existing}.`);
  }
  const notes = section(changelog, `## [${version}]`);
  if (!notes || !/ - \d{4}-\d{2}-\d{2}\s*$/.test(notes.title)) {
    throw new Error(`CHANGELOG.md has no section "## [${version}] - YYYY-MM-DD".`);
  }
  if (!notes.body) throw new Error(`The CHANGELOG.md section for ${version} is empty.`);
  if (section(changelog, '## [Unreleased]')?.body) {
    throw new Error(`CHANGELOG.md still has entries under [Unreleased]. Move them into ${version} first.`);
  }
  return { tag, prerelease: wanted.pre.length > 0, notes: notes.body };
}

function main() {
  const notesFile = process.argv[2];
  if (!notesFile) throw new Error('Usage: node scripts/release.mjs <notes-file>');
  const ref = process.env.GITHUB_REF;
  if (ref && ref !== 'refs/heads/main') throw new Error(`Releases are made from main, not ${ref}.`);

  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  // Asks the remote, because a CI checkout does not have the tags.
  const remoteTags = execFileSync('git', ['ls-remote', '--tags', '--refs', 'origin'], { encoding: 'utf8' });
  const plan = planRelease({
    version: json('package.json').version,
    lockVersion: json('package-lock.json').version,
    existingTags: remoteTags.split('\n').filter(Boolean).map((line) => line.split('refs/tags/')[1]),
    changelog: readFileSync('CHANGELOG.md', 'utf8'),
  });

  writeFileSync(notesFile, `${plan.notes}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `tag=${plan.tag}\nprerelease=${plan.prerelease}\n`);
  }
  console.log(`Ready to release ${plan.tag}${plan.prerelease ? ' (prerelease)' : ''}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`${process.env.GITHUB_ACTIONS ? '::error::' : ''}${error.message}`);
    process.exitCode = 1;
  }
}
