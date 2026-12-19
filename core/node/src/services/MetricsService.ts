import { timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';
import { federationService } from './FederationService.js';

const DURATION_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const PUBLISH_ROUTES = new Set(['/api/content', '/api/v1/publish/raw', '/api/v1/publish/signed']);

interface HistogramState {
  counts: number[]; // one entry per DURATION_BUCKETS_SECONDS
  totalCount: number;
  sumSeconds: number;
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function normalizeIp(ip: string): string {
  const trimmed = ip.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function ipMatchesRule(clientIp: string, rule: string): boolean {
  const normalizedIp = normalizeIp(clientIp);
  const trimmedRule = normalizeIp(rule);
  if (!trimmedRule) return false;
  if (normalizedIp === trimmedRule) return true;

  const slashIdx = trimmedRule.indexOf('/');
  if (slashIdx === -1) return false;

  const baseIp = parseIpv4(trimmedRule.slice(0, slashIdx));
  const targetIp = parseIpv4(normalizedIp);
  const prefix = Number(trimmedRule.slice(slashIdx + 1));
  if (baseIp === null || targetIp === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (baseIp & mask) === (targetIp & mask);
}

export class MetricsService {
  private readonly requestCounts = new Map<string, number>();
  private readonly durationHistograms = new Map<string, HistogramState>();
  private publishedArticlesTotal = 0;

  recordRequest(method: string, route: string, statusCode: number, durationSeconds: number): void {
    const cleanMethod = method.toUpperCase();
    const cleanRoute = route || 'unmatched';
    const countKey = `${cleanMethod}\0${cleanRoute}\0${statusCode}`;
    this.requestCounts.set(countKey, (this.requestCounts.get(countKey) ?? 0) + 1);

    const histKey = `${cleanMethod}\0${cleanRoute}`;
    let hist = this.durationHistograms.get(histKey);
    if (!hist) {
      hist = {
        counts: new Array(DURATION_BUCKETS_SECONDS.length).fill(0),
        totalCount: 0,
        sumSeconds: 0,
      };
      this.durationHistograms.set(histKey, hist);
    }

    for (let i = 0; i < DURATION_BUCKETS_SECONDS.length; i++) {
      if (durationSeconds <= DURATION_BUCKETS_SECONDS[i]) {
        hist.counts[i]++;
      }
    }
    hist.totalCount++;
    hist.sumSeconds += Math.max(0, durationSeconds);

    if (cleanMethod === 'POST' && statusCode >= 200 && statusCode < 300 && PUBLISH_ROUTES.has(cleanRoute)) {
      this.publishedArticlesTotal++;
    }
  }

  authorizeRequest(authHeader: string | undefined, clientIp: string): { allowed: boolean; status: number; error?: string } {
    const allowedIpsRaw = process.env.METRICS_ALLOWED_IPS ?? env.METRICS_ALLOWED_IPS ?? '';
    const allowedRules = allowedIpsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const token = (process.env.METRICS_AUTH_TOKEN ?? env.METRICS_AUTH_TOKEN ?? '').trim();

    if (allowedRules.length > 0) {
      const wildcard = allowedRules.includes('*');
      if (!wildcard && !allowedRules.some((rule) => ipMatchesRule(clientIp, rule))) {
        return { allowed: false, status: 403, error: 'Metrics access denied for client IP' };
      }
    } else if (!token) {
      const isLoopback = ipMatchesRule(clientIp, '127.0.0.1') || ipMatchesRule(clientIp, '::1');
      if (!isLoopback) {
        return { allowed: false, status: 403, error: 'Metrics access denied for non-loopback client' };
      }
    }

    if (token) {
      const provided = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const expectedBuf = Buffer.from(token, 'utf8');
      const providedBuf = Buffer.from(provided, 'utf8');
      if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
        return { allowed: false, status: 401, error: 'Invalid or missing metrics bearer token' };
      }
    }

    return { allowed: true, status: 200 };
  }

  async renderPrometheus(): Promise<string> {
    const status = await federationService.getStatus();
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();

    const lines: string[] = [
      '# HELP process_resident_memory_bytes Resident memory size in bytes.',
      '# TYPE process_resident_memory_bytes gauge',
      `process_resident_memory_bytes ${mem.rss}`,
      '# HELP process_heap_used_bytes Node.js V8 heap used in bytes.',
      '# TYPE process_heap_used_bytes gauge',
      `process_heap_used_bytes ${mem.heapUsed}`,
      '# HELP process_heap_total_bytes Node.js V8 heap total in bytes.',
      '# TYPE process_heap_total_bytes gauge',
      `process_heap_total_bytes ${mem.heapTotal}`,
      '# HELP process_cpu_user_seconds_total Total user CPU time spent in seconds.',
      '# TYPE process_cpu_user_seconds_total counter',
      `process_cpu_user_seconds_total ${(cpu.user / 1_000_000).toFixed(6)}`,
      '# HELP process_cpu_system_seconds_total Total system CPU time spent in seconds.',
      '# TYPE process_cpu_system_seconds_total counter',
      `process_cpu_system_seconds_total ${(cpu.system / 1_000_000).toFixed(6)}`,
      '# HELP process_uptime_seconds Node process uptime in seconds.',
      '# TYPE process_uptime_seconds gauge',
      `process_uptime_seconds ${process.uptime().toFixed(3)}`,
      '# HELP pressprotocol_dht_peers_total Number of connected libp2p/DHT swarm peers.',
      '# TYPE pressprotocol_dht_peers_total gauge',
      `pressprotocol_dht_peers_total ${status.ipfs.peersCount}`,
      '# HELP pressprotocol_stored_articles_total Total indexed articles in local sovereign storage.',
      '# TYPE pressprotocol_stored_articles_total gauge',
      `pressprotocol_stored_articles_total ${status.storage.totalContent}`,
      '# HELP pressprotocol_pinned_cids_total Total locally pinned IPFS CIDs.',
      '# TYPE pressprotocol_pinned_cids_total gauge',
      `pressprotocol_pinned_cids_total ${status.storage.pinnedCids}`,
      '# HELP pressprotocol_published_articles_total Total articles pinned and published since node start.',
      '# TYPE pressprotocol_published_articles_total counter',
      `pressprotocol_published_articles_total ${this.publishedArticlesTotal}`,
      '# HELP pressprotocol_tor_circuits_active Whether Tor v3 hidden service is active (1) or inactive (0).',
      '# TYPE pressprotocol_tor_circuits_active gauge',
      `pressprotocol_tor_circuits_active ${status.tor.ready ? 1 : 0}`,
      '# HELP pressprotocol_federation_peers_total Number of configured federation peers.',
      '# TYPE pressprotocol_federation_peers_total gauge',
      `pressprotocol_federation_peers_total ${status.federation.peersCount}`,
      '# HELP pressprotocol_requests_total Total HTTP API calls partitioned by method, route, and status.',
      '# TYPE pressprotocol_requests_total counter',
    ];

    for (const [key, count] of this.requestCounts.entries()) {
      const [method, route, code] = key.split('\0');
      lines.push(
        `pressprotocol_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${escapeLabel(code)}"} ${count}`
      );
    }

    lines.push(
      '# HELP pressprotocol_request_duration_seconds HTTP request duration in seconds.',
      '# TYPE pressprotocol_request_duration_seconds histogram'
    );

    for (const [key, hist] of this.durationHistograms.entries()) {
      const [method, route] = key.split('\0');
      const labels = `method="${escapeLabel(method)}",route="${escapeLabel(route)}"`;
      for (let i = 0; i < DURATION_BUCKETS_SECONDS.length; i++) {
        lines.push(`pressprotocol_request_duration_seconds_bucket{${labels},le="${DURATION_BUCKETS_SECONDS[i]}"} ${hist.counts[i]}`);
      }
      lines.push(`pressprotocol_request_duration_seconds_bucket{${labels},le="+Inf"} ${hist.totalCount}`);
      lines.push(`pressprotocol_request_duration_seconds_sum{${labels}} ${hist.sumSeconds.toFixed(6)}`);
      lines.push(`pressprotocol_request_duration_seconds_count{${labels}} ${hist.totalCount}`);
    }

    return `${lines.join('\n')}\n`;
  }
}

export const metricsService = new MetricsService();
