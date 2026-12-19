import { timingSafeEqual } from 'node:crypto';
import { verifyPublication } from '@pressprotocol/sdk/protocol';
import { env } from '../config/env.js';
import { embeddedDB, EmbeddedFederationPeer } from '../lib/embedded-db.js';
import { isValidCID } from '../lib/cid.js';
import { getNodeIdentity } from '../lib/node-identity.js';
import { heliaNode } from './HeliaNode.js';
import { storageService } from './StorageService.js';
import { torService } from './TorService.js';
import { maintenanceService } from './MaintenanceService.js';

export type AutoPinPolicy = 'all' | 'followed' | 'trending';

export interface GossipPayload {
  cid: string;
  title: string;
  tags?: string[];
  signature: string;
  publicKey: string;
  timestamp: string;
  mirrors?: Array<{ type: string; url: string }>;
}

export interface NodeStatusResponse {
  nodeId: string;
  name: string;
  version: string;
  specification: string;
  status: 'online' | 'degraded';
  uptimeSeconds: number;
  mode: 'sovereign' | 'hybrid';
  nodePublicKey: string;
  timestamp: string;
  ipfs: {
    ready: boolean;
    peerId: string | null;
    peersCount: number;
    dhtActive: boolean;
    pinnedCount: number;
  };
  tor: {
    enabled: boolean;
    onionAddress: string | null;
    socksProxy: string;
    ready: boolean;
  };
  federation: {
    peersCount: number;
    autoPinPolicy: AutoPinPolicy;
    gossipsRelayed: number;
    followedKeysCount: number;
    gatedSwarm: boolean;
    pskProtected: boolean;
    whitelistActive: boolean;
  };
  storage: {
    totalContent: number;
    pinnedCids: number;
    dataDir: string;
    cacheBytes: number;
    cacheFiles: number;
    maxStorageBytes: number;
    dbBytes: number;
    walBytes: number;
    prunedFilesTotal: number;
    lastCompactedAt: string | null;
  };
}

export class FederationService {
  private startTime = Date.now();
  private autoPinPolicy: AutoPinPolicy;
  private followedKeys = new Set<string>();
  private trendingScores = new Map<string, number>(); // CID -> count
  private gossipedCids = new Set<string>(); // to prevent loops
  private federationPsk: string = env.FEDERATION_PSK || '';
  private peerWhitelist = new Set<string>(
    (env.PEER_WHITELIST || '').split(',').map((s) => s.trim()).filter(Boolean)
  );

  constructor() {
    this.autoPinPolicy = (env.AUTO_PIN_POLICY as AutoPinPolicy) || 'all';
    maintenanceService.startScheduler();
  }

  public setPsk(psk: string): void {
    this.federationPsk = psk.trim();
  }

  public getPsk(): string {
    return this.federationPsk;
  }

  public setPeerWhitelist(whitelist: string[]): void {
    this.peerWhitelist = new Set(whitelist.map((s) => s.trim()).filter(Boolean));
  }

  public getPeerWhitelist(): string[] {
    return Array.from(this.peerWhitelist);
  }

  public validatePsk(incomingPsk?: string): boolean {
    if (!this.federationPsk) return true; // Open federation
    if (!incomingPsk) return false;
    const expected = Buffer.from(this.federationPsk, 'utf-8');
    const incoming = Buffer.from(incomingPsk, 'utf-8');
    return expected.length === incoming.length && timingSafeEqual(expected, incoming);
  }

  public isPeerAllowed(identifier: string): boolean {
    if (this.peerWhitelist.size === 0) return true; // Open whitelist
    return this.peerWhitelist.has(identifier);
  }

  public async getStatus(): Promise<NodeStatusResponse> {
    const isSovereign = !env.PINATA_API_KEY;
    const ipfsStats = heliaNode.getStats();
    const torStatus = await torService.getTorStatus();
    const pins = embeddedDB.getPins();
    const totalContent = embeddedDB.countContent();
    const peers = embeddedDB.listFederationPeers();
    const meta = embeddedDB.getMeta();
    const storageTelemetry = maintenanceService.getStorageTelemetry();

    return {
      nodeId: meta.nodeId,
      name: env.NODE_NAME,
      version: '1.0.0-sovereign',
      specification: 'RFC-PP-007-WAVE4-COMPLETE-INFRA',
      status: 'online',
      uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
      mode: isSovereign ? 'sovereign' : 'hybrid',
      timestamp: new Date().toISOString(),
      ipfs: {
        ready: heliaNode.isReady(),
        peerId: ipfsStats ? ipfsStats.peerId : null,
        peersCount: ipfsStats ? ipfsStats.peers : 0,
        dhtActive: heliaNode.isReady() && (ipfsStats?.peers ?? 0) > 0,
        pinnedCount: pins.length,
      },
      nodePublicKey: (await getNodeIdentity()).publicKey,
      tor: torStatus,
      federation: {
        peersCount: peers.length,
        autoPinPolicy: this.autoPinPolicy,
        gossipsRelayed: meta.gossipCount,
        followedKeysCount: this.followedKeys.size,
        gatedSwarm: Boolean(this.federationPsk || this.peerWhitelist.size > 0),
        pskProtected: Boolean(this.federationPsk),
        whitelistActive: this.peerWhitelist.size > 0,
      },
      storage: {
        totalContent,
        pinnedCids: pins.length,
        dataDir: env.DATA_DIR,
        ...storageTelemetry,
      },
    };
  }

  public addPeer(url: string, name?: string): EmbeddedFederationPeer {
    return embeddedDB.addFederationPeer({ url, name });
  }

  public removePeer(url: string): boolean {
    return embeddedDB.removeFederationPeer(url);
  }

  public getPeers(): EmbeddedFederationPeer[] {
    return embeddedDB.listFederationPeers();
  }

  public setAutoPinPolicy(policy: AutoPinPolicy, followedKeys?: string[]): void {
    this.autoPinPolicy = policy;
    if (followedKeys) {
      this.followedKeys = new Set(followedKeys);
    }
  }

  public getAutoPinPolicy(): { policy: AutoPinPolicy; followedKeys: string[] } {
    return {
      policy: this.autoPinPolicy,
      followedKeys: Array.from(this.followedKeys),
    };
  }

  public async handleGossip(
    payload: GossipPayload,
    options?: { psk?: string; senderUrl?: string }
  ): Promise<{
    accepted: boolean;
    pinned: boolean;
    signatureStatus?: 'verified' | 'legacy' | 'unsigned';
    reason?: string;
  }> {
    // 1. Enforce Pre-Shared Key (PSK) if configured for gated consortium swarms
    if (this.federationPsk && !this.validatePsk(options?.psk)) {
      return { accepted: false, pinned: false, reason: 'Unauthorized: Invalid Federation PSK' };
    }

    // 2. Enforce Peer Whitelist if configured for gated consortium swarms
    if (this.peerWhitelist.size > 0) {
      const allowedByPubKey = payload.publicKey && this.isPeerAllowed(payload.publicKey);
      const allowedBySender = options?.senderUrl && this.isPeerAllowed(options.senderUrl);
      if (!allowedByPubKey && !allowedBySender) {
        return { accepted: false, pinned: false, reason: 'Forbidden: Peer not in private consortium whitelist' };
      }
    }

    if (!payload.cid || !payload.title) {
      return { accepted: false, pinned: false, reason: 'Missing CID or title in gossip payload' };
    }
    if (!isValidCID(payload.cid)) {
      return { accepted: false, pinned: false, reason: 'Invalid CID in gossip payload' };
    }

    // 3. Cryptographic verification of the exact signed payload. The signature must bind
    //    the title/tags/timestamp AND the article body (v2). v1 metadata-only signatures
    //    are accepted as 'legacy'; unsigned gossip is refused unless explicitly allowed.
    const hasSignature = Boolean(payload.signature && payload.publicKey);
    let signatureStatus: 'verified' | 'legacy' | 'unsigned' = 'unsigned';
    if (!hasSignature) {
      if (env.ALLOW_UNSIGNED_GOSSIP !== 'true') {
        return { accepted: false, pinned: false, reason: 'Unsigned gossip rejected (set ALLOW_UNSIGNED_GOSSIP=true to opt out)' };
      }
    } else {
      let content: string | undefined;
      try {
        const fetched = await storageService.getContentFromIPFS(payload.cid);
        content = typeof fetched === 'string' ? fetched : fetched?.content;
      } catch {
        return { accepted: false, pinned: false, reason: `Cannot verify gossip: content for CID ${payload.cid} is not retrievable` };
      }
      const verification = await verifyPublication({
        title: payload.title,
        tags: payload.tags || [],
        timestamp: payload.timestamp,
        content,
        publicKey: payload.publicKey,
        signature: payload.signature,
      });
      if (!verification.signatureValid) {
        return { accepted: false, pinned: false, reason: `Invalid gossip signature (status: ${verification.status})` };
      }
      signatureStatus = verification.status === 'verified' ? 'verified' : 'legacy';
    }

    // Index content into embedded DB
    await embeddedDB.saveContent({
      cid: payload.cid,
      title: payload.title,
      tags: payload.tags || ['federated'],
      publisherPubKey: payload.publicKey || 'anonymous',
      signature: payload.signature || '',
    });

    // Determine auto-pinning decision based on node policy
    let shouldPin = false;
    if (this.autoPinPolicy === 'all') {
      shouldPin = true;
    } else if (this.autoPinPolicy === 'followed') {
      shouldPin = this.followedKeys.has(payload.publicKey);
    } else if (this.autoPinPolicy === 'trending') {
      const count = (this.trendingScores.get(payload.cid) || 0) + 1;
      this.trendingScores.set(payload.cid, count);
      shouldPin = count >= 2; // threshold for trending
    }

    if (shouldPin) {
      embeddedDB.addPin(payload.cid);
      if (heliaNode.isReady()) {
        await heliaNode.provide(payload.cid);
      }
    }

    embeddedDB.incrementGossipCount();
    this.gossipedCids.add(payload.cid);

    return {
      accepted: true,
      pinned: shouldPin,
      signatureStatus,
    };
  }

  public getPinnedCids(): string[] {
    return embeddedDB.getPins();
  }
}

export const federationService = new FederationService();
