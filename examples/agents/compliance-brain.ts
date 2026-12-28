import type { JobContext } from '../../src/types';

export type ComplianceRiskCategory = 'ssn' | 'api_key' | 'credit_card' | 'policy_phrase';

export interface ComplianceRiskFlag {
  category: ComplianceRiskCategory;
  severity: 'high' | 'critical';
  excerpt: string;
}

export interface ComplianceBrainPayload {
  noteTitle: string;
  noteText: string;
  maxMemoryEntries?: number;
}

export interface CompactedMemoryEntry {
  id: string;
  title: string;
  scannedAt: number;
  riskCount: number;
  categories: ComplianceRiskCategory[];
  redactedSummary: string;
}

export interface ComplianceBrainCheckpoint {
  totalScans: number;
  totalRiskFlags: number;
  compactedMemory: CompactedMemoryEntry[];
  lastFlags: ComplianceRiskFlag[];
  updatedAt: number;
}

const RISK_PATTERNS: Array<{
  category: ComplianceRiskCategory;
  severity: 'high' | 'critical';
  regex: RegExp;
  label: string;
}> = [
  {
    category: 'ssn',
    severity: 'critical',
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
    label: '[REDACTED-SSN]',
  },
  {
    category: 'api_key',
    severity: 'critical',
    regex: /\b(?:sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{8,}|AIza[a-zA-Z0-9_-]{10,})\b/g,
    label: '[REDACTED-API-KEY]',
  },
  {
    category: 'credit_card',
    severity: 'critical',
    regex: /\b(?:\d{4}[- ]?){3}\d{4}\b/g,
    label: '[REDACTED-CARD]',
  },
  {
    category: 'policy_phrase',
    severity: 'high',
    regex: /\b(?:unapproved disclosure|off-channel|bypass audit|export customer pii)\b/gi,
    label: '[POLICY-FLAG]',
  },
];

/**
 * Pure local compliance scanner that detects PII, credentials, and policy-risk phrases
 * and returns redacted excerpts so sensitive values are never copied into audit logs.
 */
export function scanComplianceRisks(text: string): ComplianceRiskFlag[] {
  const flags: ComplianceRiskFlag[] = [];
  let sanitized = text;
  for (const rule of RISK_PATTERNS) {
    sanitized = sanitized.replace(rule.regex, rule.label);
  }

  for (const rule of RISK_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(text)) {
      flags.push({
        category: rule.category,
        severity: rule.severity,
        excerpt: sanitized.slice(0, 140),
      });
    }
  }
  return flags;
}

/**
 * Use Case 03 handler: Local-First Compliance & Second Brain Agent.
 * Scans local notes for PII/policy risks off the main thread, redacts sensitive material,
 * compacts rolling memory to a bounded window, and persists encrypted checkpoints across key rotations.
 */
export async function runComplianceBrainStep(
  ctx: JobContext<ComplianceBrainPayload, ComplianceBrainCheckpoint>
): Promise<void> {
  if (ctx.signal.aborted) {
    throw new Error('Compliance brain aborted');
  }

  const prev = (await ctx.getCheckpoint()) ?? {
    totalScans: 0,
    totalRiskFlags: 0,
    compactedMemory: [],
    lastFlags: [],
    updatedAt: Date.now(),
  };

  const title = ctx.payload?.noteTitle?.trim() || 'Untitled Local Note';
  const noteText = ctx.payload?.noteText ?? '';
  const maxEntries = Math.max(1, ctx.payload?.maxMemoryEntries ?? 6);

  const flags = scanComplianceRisks(noteText);
  let redacted = noteText;
  for (const rule of RISK_PATTERNS) {
    redacted = redacted.replace(rule.regex, rule.label);
  }

  const entry: CompactedMemoryEntry = {
    id: ctx.runId.slice(0, 8),
    title,
    scannedAt: Date.now(),
    riskCount: flags.length,
    categories: flags.map((f) => f.category),
    redactedSummary:
      redacted.length > 110 ? `${redacted.slice(0, 107)}...` : redacted || '(empty note)',
  };

  const compactedMemory = [...prev.compactedMemory, entry].slice(-maxEntries);

  await ctx.saveCheckpoint({
    totalScans: prev.totalScans + 1,
    totalRiskFlags: prev.totalRiskFlags + flags.length,
    compactedMemory,
    lastFlags: flags,
    updatedAt: Date.now(),
  });
}
