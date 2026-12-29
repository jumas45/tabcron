// Plain JavaScript, so the library's type check does not need Node's types.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const env = process.env;

/** Prefers an installed Chrome, as playwright.config.ts does. */
const chrome = '/usr/bin/google-chrome';
export const chromePath = existsSync(chrome) ? chrome : undefined;

export const newProfileDir = () => mkdtempSync(join(tmpdir(), 'tabcron-soak-'));

export function saveReport(name, report) {
  mkdirSync('soak-results', { recursive: true });
  writeFileSync(`soak-results/${name}.json`, JSON.stringify(report, null, 2));
}

/** All processes of the browser that uses this profile folder, children included. */
function processesOf(profileDir) {
  const parents = new Map();
  const found = new Set();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const pid = Number(entry);
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      parents.set(pid, Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(profileDir)) found.add(pid);
    } catch {
      // The process ended while we were looking.
    }
  }
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    for (const [pid, parent] of parents) if (found.has(parent)) found.add(pid);
  }
  found.delete(process.pid);
  return [...found];
}

/** Sends a signal to the whole browser. SIGSTOP freezes it, SIGCONT resumes it, SIGKILL crashes it. */
export function signalBrowser(profileDir, signal) {
  const pids = processesOf(profileDir);
  if (pids.length === 0) throw new Error(`No browser process found for ${profileDir}`);
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  return pids.length;
}
