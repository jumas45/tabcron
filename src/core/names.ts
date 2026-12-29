/**
 * Builds a lock, channel, key, or meta name such as `tabcron:job:<namespace>:<jobId>`. Colons
 * inside a part are escaped so that ("a", "b:c") and ("a:b", "c") never produce the same name.
 */
export function scopedName(kind: string, ...parts: string[]): string {
  return ['tabcron', kind, ...parts.map((p) => p.replace(/[%:]/g, encodeURIComponent))].join(':');
}
