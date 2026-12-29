export function signalBrowser(profileDir: string, signal: 'SIGSTOP' | 'SIGCONT' | 'SIGKILL'): number;
export function newProfileDir(): string;
export function saveReport(name: string, report: unknown): void;
export const chromePath: string | undefined;
export const env: Record<string, string | undefined>;
