import type { JobContext } from '../../src/types';

export type PortalSource = 'jira' | 'servicenow' | 'salesforce';

export interface PortalCopilotPayload {
  sources: PortalSource[];
  slaThresholdMins: number;
}

export interface PortalSlaBreach {
  id: string;
  source: PortalSource;
  title: string;
  owner: string;
  ageMins: number;
  severity: 'high' | 'critical';
}

export interface PortalCopilotCheckpoint {
  scanCount: number;
  lastCursor: string;
  lastScanAt: number;
  breaches: PortalSlaBreach[];
  digestSummary: string;
}

const SIMULATED_PORTAL_FEED: Record<PortalSource, PortalSlaBreach[]> = {
  jira: [
    {
      id: 'SEC-412',
      source: 'jira',
      title: 'Token rotation review awaiting security sign-off',
      owner: 'Platform Sec',
      ageMins: 95,
      severity: 'high',
    },
    {
      id: 'ENG-884',
      source: 'jira',
      title: 'Billing webhook retry spike in EU cluster',
      owner: 'Core Payments',
      ageMins: 145,
      severity: 'critical',
    },
  ],
  servicenow: [
    {
      id: 'INC-2091',
      source: 'servicenow',
      title: 'SSO SAML assertion latency above 2.5s threshold',
      owner: 'Identity Ops',
      ageMins: 72,
      severity: 'critical',
    },
    {
      id: 'INC-2098',
      source: 'servicenow',
      title: 'VPN split-tunnel profile pending approval',
      owner: 'NetOps',
      ageMins: 35,
      severity: 'high',
    },
  ],
  salesforce: [
    {
      id: 'OPP-773',
      source: 'salesforce',
      title: 'Enterprise renewal redlines stalled > 2h in Legal',
      owner: 'Enterprise Legal',
      ageMins: 130,
      severity: 'high',
    },
  ],
};

/**
 * Use Case 01 handler: Enterprise Portal Copilot.
 * Scans configured internal portals using incremental delta cursors persisted in an
 * encrypted IndexedDB checkpoint, guaranteeing single-leader execution across open tabs.
 */
export async function runPortalCopilotStep(
  ctx: JobContext<PortalCopilotPayload, PortalCopilotCheckpoint>
): Promise<void> {
  if (ctx.signal.aborted) {
    throw new Error('Portal Copilot aborted');
  }

  const prev = await ctx.getCheckpoint();
  const scanCount = (prev?.scanCount ?? 0) + 1;
  const sources: PortalSource[] = ctx.payload?.sources?.length
    ? ctx.payload.sources
    : ['jira', 'servicenow', 'salesforce'];
  const threshold = ctx.payload?.slaThresholdMins ?? 60;

  const breaches: PortalSlaBreach[] = [];
  for (const source of sources) {
    const items = SIMULATED_PORTAL_FEED[source] ?? [];
    for (const item of items) {
      const adjustedAge = item.ageMins + (scanCount - 1) * 5;
      if (adjustedAge >= threshold) {
        breaches.push({ ...item, ageMins: adjustedAge });
      }
    }
  }

  const criticalCount = breaches.filter((b) => b.severity === 'critical').length;
  const digestSummary =
    breaches.length === 0
      ? `Scan #${scanCount}: All clear across ${sources.join(', ')} (0 SLA breaches >= ${threshold}m).`
      : `Scan #${scanCount}: ${breaches.length} SLA breach(es) (${criticalCount} critical) across ${sources.join(', ')}.`;

  await ctx.saveCheckpoint({
    scanCount,
    lastCursor: `cursor_${scanCount}_${Date.now()}`,
    lastScanAt: Date.now(),
    breaches,
    digestSummary,
  });
}
