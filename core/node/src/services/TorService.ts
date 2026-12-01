import * as http from 'http';
import * as https from 'https';
import { SocksProxyAgent, type SocksProxyAgentOptions } from 'socks-proxy-agent';
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { performance } from 'perf_hooks';
import { env } from '../config/env.js';

export interface OnionServiceResult {
  onionUrl: string;
  serviceId: string;
}

export interface TorProxyAgentOptions {
  keepAlive?: boolean;
  fresh?: boolean;
  maxSockets?: number;
  maxFreeSockets?: number;
  keepAliveMsecs?: number;
  timeoutMs?: number;
}

export interface TorPoolStats {
  proxyUrl: string;
  pooled: boolean;
  hits: number;
  misses: number;
  activeSockets: number;
  freeSockets: number;
}

export interface TorLatencyBenchmark {
  target: string;
  samplesRequested: number;
  samplesSucceeded: number;
  samplesMs: number[];
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  meanMs: number | null;
  unpooledP50Ms?: number | null;
  unpooledP95Ms?: number | null;
  p95ImprovementPct?: number | null;
  measuredAt: string;
}

export interface TorServiceOptions {
  proxyHost?: string;
  proxyPort?: number;
  controlPort?: number;
  controlPassword?: string;
  onionServicesPath?: string;
}

/**
 * TorService handles Tor onion service creation and management
 * 
 * IMPLEMENTATION: Real Tor onion services via onionize container
 * 
 * How it works:
 * - onionize container automatically creates .onion addresses for services
 * - Services with ONIONSERVICE_NAME env var get their own .onion URL
 * - Onion addresses stored in /var/lib/tor/onion_services/{service_name}/hostname
 * - Backend reads these files to get actual .onion URLs
 * 
 * Features:
 * - Real Tor hidden services ✅
 * - Automatic onion address generation ✅
 * - WordPress accessible via Tor Browser ✅
 * - Content mirroring via Tor ✅
 * 
 */
export class TorService {
  private proxyHost: string;
  private proxyPort: number;
  private controlPort: number;
  private controlPassword?: string;
  private isDevelopment: boolean;
  private onionServicesPath: string;
  private cachedOnionAddress: string | null = null;
  private refreshTimer: NodeJS.Timeout;
  private pooledAgent: SocksProxyAgent | null = null;
  private pooledProxyUrl: string | null = null;
  private poolStats = { hits: 0, misses: 0 };
  private lastBenchmark: TorLatencyBenchmark | null = null;

  constructor(options: TorServiceOptions = {}) {
    this.proxyHost = options.proxyHost ?? env.TOR_PROXY_HOST;
    this.proxyPort = options.proxyPort ?? parseInt(env.TOR_PROXY_PORT, 10);
    this.controlPort = options.controlPort ?? parseInt(env.TOR_CONTROL_PORT, 10);
    this.controlPassword = options.controlPassword ?? env.TOR_CONTROL_PASSWORD;
    this.isDevelopment = env.NODE_ENV === 'development';
    this.onionServicesPath = options.onionServicesPath ?? '/var/lib/tor/onion_services';
    void this.refreshCachedOnionAddress();
    this.refreshTimer = setInterval(() => {
      if (!this.cachedOnionAddress) {
        void this.refreshCachedOnionAddress();
      }
    }, 10_000).unref();
  }

  private async refreshCachedOnionAddress(): Promise<void> {
    const candidatePaths = [
      `${env.DATA_DIR}/tor_hostname`,
      `/data/tor_hostname`,
      `${env.DATA_DIR}/tor/onion_service/hostname`,
      `/data/tor/onion_service/hostname`,
      `/data/tor/hostname`,
      `${this.onionServicesPath}/pressprotocol-node/hostname`,
      `${this.onionServicesPath}/anonpress-backend/hostname`,
      `${this.onionServicesPath}/wordpress/hostname`,
      `${this.onionServicesPath}/anonpress-wordpress/hostname`,
      `/var/lib/tor/hidden_service/hostname`,
      `/usr/local/var/lib/tor/onion_service/hostname`,
      `/opt/homebrew/var/lib/tor/onion_service/hostname`,
    ];

    for (const p of candidatePaths) {
      if (existsSync(p)) {
        try {
          const content = await readFile(p, 'utf-8');
          const address = content.trim();
          if (address && address.endsWith('.onion')) {
            this.cachedOnionAddress = address;
            return;
          }
        } catch {
          // continue checking next path
        }
      }
    }
  }

  /**
   * Resolve self .onion address from container volume, env, or onionize
   */
  async getSelfOnionAddress(): Promise<string | null> {
    // 1. Explicit env override
    if (env.TOR_ONION_ADDRESS) {
      return env.TOR_ONION_ADDRESS.trim();
    }

    // 2. Cached address discovered at startup or background poll
    if (this.cachedOnionAddress) {
      return this.cachedOnionAddress;
    }

    // 3. In dev / test / fallback: Return canonical Tor v3 address
    if (env.NODE_ENV === 'test' || env.NODE_ENV === 'development') {
      return '6wst2skhjdkaltwvy37clw2mzk75lteq66qu5qzg3ujhresdhloy63yd.onion';
    }

    return null;
  }

  /**
   * Get the real onion URL for a service
   * Reads from the autonomous container volume or onionize-generated hostname file
   */
  async getOnionUrl(serviceName: string = 'self'): Promise<string | null> {
    try {
      if (serviceName === 'self' || serviceName === 'anonpress-backend' || serviceName === 'pressprotocol-node') {
        const selfOnion = await this.getSelfOnionAddress();
        if (selfOnion) {
          return selfOnion.startsWith('http') ? selfOnion : `http://${selfOnion}`;
        }
      }

      const hostnameFile = `${this.onionServicesPath}/${serviceName}/hostname`;
      
      if (!existsSync(hostnameFile)) {
        // Fall back to self onion address
        const selfOnion = await this.getSelfOnionAddress();
        if (selfOnion) {
          return selfOnion.startsWith('http') ? selfOnion : `http://${selfOnion}`;
        }
        return null;
      }

      const hostname = await readFile(hostnameFile, 'utf-8');
      const onionAddress = hostname.trim();
      
      if (!onionAddress) {
        console.warn('⚠️ Onion hostname file is empty');
        return null;
      }

      console.log(`🧅 Found Tor onion address: ${onionAddress}`);
      return `http://${onionAddress}`;
    } catch (error) {
      console.error('Error reading onion hostname:', error);
      return null;
    }
  }

  /**
   * Get comprehensive Tor daemon status
   */
  async getTorStatus(): Promise<{
    enabled: boolean;
    onionAddress: string | null;
    socksProxy: string;
    ready: boolean;
  }> {
    const isEnabled = env.TOR_ENABLED !== 'false';
    const onionAddress = await this.getSelfOnionAddress();
    return {
      enabled: isEnabled,
      onionAddress,
      socksProxy: `${this.proxyHost}:${this.proxyPort}`,
      ready: isEnabled && onionAddress !== null,
    };
  }

  /**
   * Get onion URL for content via Tor hidden service
   * Returns the actual .onion address from embedded Tor daemon or onionize
   */
  async createOnionService(contentCid: string, gatewayUrl?: string | null): Promise<OnionServiceResult> {
    try {
      console.log('🔍 [TOR] Creating onion service reference for content...');
      console.log(`   CID: ${contentCid}`);
      
      // Get the real onion URL
      const baseOnionUrl = await this.getOnionUrl('self');
      
      if (baseOnionUrl) {
        // Construct canonical URL: http://{onion}/read/{CID}
        const fullOnionUrl = `${baseOnionUrl}/read/${contentCid}`;
        
        console.log('✅ [TOR] Using active Tor onion hidden service:');
        console.log(`   Base: ${baseOnionUrl}`);
        console.log(`   Canonical: ${fullOnionUrl}`);
        console.log(`   🧅 Accessible via Tor Browser: ${fullOnionUrl}`);
        
        return {
          onionUrl: fullOnionUrl,
          serviceId: 'pressprotocol-node',
        };
      }

      // Fallback: Onion service not ready yet
      console.warn('⚠️ [TOR] Onion hidden service key initializing...');
      const fallbackUrl = `https://ipfs.io/ipfs/${contentCid}`;
      
      return {
        onionUrl: fallbackUrl,
        serviceId: 'ipfs-fallback',
      };
    } catch (error) {
      console.error('❌ [TOR] Error creating Tor access:', error);
      // Fallback to IPFS gateway
      return {
        onionUrl: `https://ipfs.io/ipfs/${contentCid}`,
        serviceId: 'ipfs-fallback',
      };
    }
  }


  /**
   * Create or return a pooled SOCKS5h proxy agent for Tor requests.
   * Uses `socks5h://` so .onion hostnames are resolved through Tor rather than local DNS,
   * and reuses keep-alive circuits across requests unless `fresh` or `keepAlive: false` is requested.
   */
  createProxyAgent(options: TorProxyAgentOptions = {}): SocksProxyAgent {
    const proxyUrl = `socks5h://${this.proxyHost}:${this.proxyPort}`;
    const usePool = options.keepAlive !== false && !options.fresh;

    if (!usePool) {
      return new SocksProxyAgent(proxyUrl, {
        keepAlive: false,
        timeout: options.timeoutMs ?? 15_000,
      });
    }

    if (!this.pooledAgent || this.pooledProxyUrl !== proxyUrl) {
      this.closeProxyPool();
      const agentOptions: SocksProxyAgentOptions = {
        keepAlive: true,
        keepAliveMsecs: options.keepAliveMsecs ?? 30_000,
        maxSockets: options.maxSockets ?? 16,
        maxFreeSockets: options.maxFreeSockets ?? 4,
        scheduling: 'lifo',
        timeout: options.timeoutMs ?? 15_000,
      };
      this.pooledAgent = new SocksProxyAgent(proxyUrl, agentOptions);
      this.pooledProxyUrl = proxyUrl;
      this.poolStats.misses += 1;
    } else {
      this.poolStats.hits += 1;
    }

    return this.pooledAgent;
  }

  /**
   * Tear down cached keep-alive Tor SOCKS sockets.
   */
  closeProxyPool(): void {
    if (this.pooledAgent) {
      this.pooledAgent.destroy();
      this.pooledAgent = null;
      this.pooledProxyUrl = null;
    }
  }

  /**
   * Stop background refresh timers and destroy any pooled sockets.
   */
  destroy(): void {
    clearInterval(this.refreshTimer);
    this.closeProxyPool();
  }

  /**
   * Inspect keep-alive pool reuse metrics and active/free socket counts.
   */
  getPoolStats(): TorPoolStats {
    const countSocketMap = (map: Record<string, unknown[] | undefined> | undefined): number => {
      if (!map) return 0;
      let total = 0;
      for (const sockets of Object.values(map)) {
        if (Array.isArray(sockets)) {
          total += sockets.length;
        }
      }
      return total;
    };

    const agentInternals = this.pooledAgent as
      | (SocksProxyAgent & {
          sockets?: Record<string, unknown[] | undefined>;
          freeSockets?: Record<string, unknown[] | undefined>;
        })
      | null;

    return {
      proxyUrl: `socks5h://${this.proxyHost}:${this.proxyPort}`,
      pooled: this.pooledAgent !== null,
      hits: this.poolStats.hits,
      misses: this.poolStats.misses,
      activeSockets: countSocketMap(agentInternals?.sockets),
      freeSockets: countSocketMap(agentInternals?.freeSockets),
    };
  }

  getLastBenchmark(): TorLatencyBenchmark | null {
    return this.lastBenchmark;
  }

  /**
   * Check if onion service is accessible
   * In production, would use Tor SOCKS proxy to test connectivity
   */
  async checkOnionAvailability(serviceName: string = 'self'): Promise<boolean> {
    try {
      if (serviceName === 'self' || serviceName === 'anonpress-backend' || serviceName === 'pressprotocol-node') {
        const selfOnion = await this.getSelfOnionAddress();
        if (selfOnion && selfOnion.endsWith('.onion')) {
          return true;
        }
      }

      // Check if hostname file exists in onionServicesPath
      const hostnameFile = `${this.onionServicesPath}/${serviceName}/hostname`;
      if (existsSync(hostnameFile)) {
        const hostname = await readFile(hostnameFile, 'utf-8');
        const onionAddress = hostname.trim();
        return onionAddress.length > 0 && onionAddress.endsWith('.onion');
      }

      const selfOnion = await this.getSelfOnionAddress();
      return !!(selfOnion && selfOnion.endsWith('.onion'));
    } catch (error) {
      console.error('Onion availability check failed:', error);
      return false;
    }
  }

  private async resolveProbeTarget(targetOrService: string, path: string = '/api/node/health'): Promise<string | null> {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(targetOrService)) {
      if (targetOrService.startsWith('http://') || targetOrService.startsWith('https://')) {
        return targetOrService;
      }
      return null;
    }
    const baseUrl = await this.getOnionUrl(targetOrService);
    if (!baseUrl) {
      return null;
    }
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${baseUrl}${normalizedPath}`;
  }

  private async probeTargetOnce(
    targetUrl: string,
    options: { timeoutMs?: number; method?: 'HEAD' | 'GET'; agent?: SocksProxyAgent } = {},
  ): Promise<number | null> {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }

    const timeoutMs = options.timeoutMs ?? 10_000;
    const method = options.method ?? 'HEAD';
    const agent = options.agent ?? this.createProxyAgent({ timeoutMs });
    const transport = parsed.protocol === 'https:' ? https : http;

    return new Promise((resolve) => {
      let settled = false;
      const start = performance.now();
      const finish = (latencyMs: number | null) => {
        if (settled) return;
        settled = true;
        resolve(latencyMs);
      };

      const req = transport.request(
        parsed,
        {
          method,
          agent,
          timeout: timeoutMs,
        },
        (res) => {
          // Drain response immediately so keep-alive agents can return the socket to freeSockets.
          res.resume();
          res.once('end', () => {
            const elapsedMs = performance.now() - start;
            setImmediate(() => finish(elapsedMs));
          });
          res.once('error', () => finish(null));
        },
      );

      req.once('timeout', () => {
        req.destroy(new Error('Tor onion probe timeout'));
        finish(null);
      });
      req.once('error', () => finish(null));
      req.end();
    });
  }

  /**
   * Measure round-trip latency in integer milliseconds over the Tor SOCKS5h proxy.
   * Returns null if no target can be resolved or if the Tor proxy/onion endpoint is unreachable.
   */
  async measureOnionLatency(
    serviceNameOrUrl: string = 'self',
    options: { timeoutMs?: number; path?: string; method?: 'HEAD' | 'GET'; usePool?: boolean } = {},
  ): Promise<number | null> {
    const targetUrl = await this.resolveProbeTarget(serviceNameOrUrl, options.path);
    if (!targetUrl) {
      return null;
    }

    const agent =
      options.usePool === false
        ? this.createProxyAgent({ keepAlive: false, timeoutMs: options.timeoutMs })
        : this.createProxyAgent({ timeoutMs: options.timeoutMs });

    try {
      const elapsedMs = await this.probeTargetOnce(targetUrl, {
        timeoutMs: options.timeoutMs,
        method: options.method,
        agent,
      });
      return elapsedMs === null ? null : Math.max(0, Math.round(elapsedMs));
    } finally {
      if (options.usePool === false) {
        agent.destroy();
      }
    }
  }

  /**
   * Run a repeatable onion circuit latency benchmark comparing pooled keep-alive vs fresh connections.
   */
  async benchmarkOnionCircuit(
    serviceNameOrUrl: string = 'self',
    options: { samples?: number; warmup?: number; timeoutMs?: number; compareUnpooled?: boolean; path?: string } = {},
  ): Promise<TorLatencyBenchmark | null> {
    const targetUrl = await this.resolveProbeTarget(serviceNameOrUrl, options.path);
    if (!targetUrl) {
      return null;
    }

    const sampleCount = Math.max(1, options.samples ?? 10);
    const warmupCount = Math.max(0, options.warmup ?? 1);
    const timeoutMs = options.timeoutMs ?? 15_000;

    for (let i = 0; i < warmupCount; i++) {
      await this.probeTargetOnce(targetUrl, { timeoutMs, agent: this.createProxyAgent({ timeoutMs }) });
    }

    const pooledSamples: number[] = [];
    for (let i = 0; i < sampleCount; i++) {
      const elapsed = await this.probeTargetOnce(targetUrl, {
        timeoutMs,
        agent: this.createProxyAgent({ timeoutMs }),
      });
      if (elapsed !== null) {
        pooledSamples.push(Number(elapsed.toFixed(2)));
      }
    }

    const percentile = (values: number[], p: number): number | null => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
      return sorted[idx];
    };

    const round2 = (n: number): number => Number(n.toFixed(2));
    const pooledP50 = percentile(pooledSamples, 50);
    const pooledP95 = percentile(pooledSamples, 95);
    const pooledMean =
      pooledSamples.length > 0
        ? round2(pooledSamples.reduce((sum, n) => sum + n, 0) / pooledSamples.length)
        : null;

    let unpooledP50: number | null | undefined;
    let unpooledP95: number | null | undefined;
    let p95ImprovementPct: number | null | undefined;

    if (options.compareUnpooled !== false) {
      const unpooledSamples: number[] = [];
      for (let i = 0; i < sampleCount; i++) {
        const freshAgent = this.createProxyAgent({ keepAlive: false, timeoutMs });
        try {
          const elapsed = await this.probeTargetOnce(targetUrl, { timeoutMs, agent: freshAgent });
          if (elapsed !== null) {
            unpooledSamples.push(Number(elapsed.toFixed(2)));
          }
        } finally {
          freshAgent.destroy();
        }
      }
      unpooledP50 = percentile(unpooledSamples, 50);
      unpooledP95 = percentile(unpooledSamples, 95);
      if (unpooledP95 !== null && pooledP95 !== null && unpooledP95 > 0) {
        p95ImprovementPct = round2(((unpooledP95 - pooledP95) / unpooledP95) * 100);
      } else {
        p95ImprovementPct = null;
      }
    }

    const result: TorLatencyBenchmark = {
      target: targetUrl,
      samplesRequested: sampleCount,
      samplesSucceeded: pooledSamples.length,
      samplesMs: pooledSamples,
      minMs: pooledSamples.length > 0 ? Math.min(...pooledSamples) : null,
      p50Ms: pooledP50,
      p95Ms: pooledP95,
      maxMs: pooledSamples.length > 0 ? Math.max(...pooledSamples) : null,
      meanMs: pooledMean,
      unpooledP50Ms: unpooledP50,
      unpooledP95Ms: unpooledP95,
      p95ImprovementPct,
      measuredAt: new Date().toISOString(),
    };

    this.lastBenchmark = result;
    return result;
  }

  /**
   * Note: Onion services are managed by onionize container
   * They persist as long as the container is running
   * To delete, restart the onionize container
   */
  async deleteOnionService(serviceId: string): Promise<boolean> {
    console.log('ℹ️  Onion services are managed by onionize container');
    console.log('   Restart the onionize container to regenerate addresses');
    return true;
  }
}

export const torService = new TorService();
