import { Hono } from 'hono';
import { publishContentSchema, validationError } from '../lib/limits';
import { attributeSubmission } from '../lib/signing';
import { getRecentContentFromDB, indexContentInDB } from '../services/db';
import { raceIPFSGateways } from '../services/gateways';
import { PinataService } from '../services/pinata';
import { Env, PublishContentInput, PublishResponseData } from '../types';

export const contentRoutes = new Hono<{ Bindings: Env }>();

function buildTorMirrorUrl(cid: string, onionGateway?: string): string {
  const onionHost = onionGateway || '6wst2skhjdkaltwvy37clw2mzk75lteq66qu5qzg3ujhresdhloy63yd.onion';
  if (!onionHost) return '';
  const base = onionHost.startsWith('http') ? onionHost : `http://${onionHost}`;
  return `${base.replace(/\/+$/, '')}/read/${cid}`;
}

contentRoutes.post('/api/content', async (c) => {
  try {
    const parsed = publishContentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationError(c, parsed.error);
    const body: PublishContentInput = parsed.data;

    const title = body.title;
    const content = body.content;
    const tags = Array.isArray(body.tags) ? body.tags : [];
    const timestamp = body.timestamp || new Date().toISOString();
    const appBaseUrl = c.env.PUBLIC_APP_URL || 'https://pressprotocol.com';

    const attributed = await attributeSubmission({
      title,
      tags,
      timestamp,
      content,
      publicKey: body.publicKey,
      signature: body.signature,
    });
    if (!attributed.ok) {
      return c.json(
        { success: false, error: 'Signature verification failed', verification: attributed.verification },
        401
      );
    }
    const { pubkey: publisherPubKey, signature, sigVersion, status: signatureStatus } = attributed.attribution;

    const pinata = new PinataService(c.env);
    const pinResult = await pinata.pinJSON(
      title,
      content,
      tags,
      { pubkey: publisherPubKey, signature, ...(sigVersion ? { sigVersion } : {}) },
      timestamp
    );

    const shareUrl = `${appBaseUrl.replace(/\/+$/, '')}/read/${pinResult.cid}`;
    const gatewayMirror = `https://cloudflare-ipfs.com/ipfs/${pinResult.cid}`;
    const torMirror = buildTorMirrorUrl(pinResult.cid, c.env.TOR_ONION_GATEWAY);

    const mirrors = {
      ipfs: pinResult.gatewayUrl,
      tor: torMirror,
      gateway: gatewayMirror,
    };

    if (c.env.DATABASE_URL) {
      c.executionCtx.waitUntil(
        indexContentInDB(c.env, {
          cid: pinResult.cid,
          title,
          tags,
          publisherPubKey,
          signature,
          mirrors: [
            { type: 'ipfs', url: pinResult.gatewayUrl, available: true },
            { type: 'gateway', url: gatewayMirror, available: true },
            ...(torMirror ? [{ type: 'tor', url: torMirror, available: true }] : []),
          ],
        })
      );
    }

    const responseData: PublishResponseData = {
      cid: pinResult.cid,
      ipfsUrl: pinResult.ipfsUrl,
      gatewayUrl: pinResult.gatewayUrl,
      shareUrl,
      title,
      tags,
      createdAt: timestamp,
      publisher: {
        pubkey: publisherPubKey,
        signature,
        walletAddress: body.walletAddress,
      },
      signatureStatus,
      mirrors,
    };

    return c.json({
      success: true,
      data: responseData,
    });
  } catch (err: any) {
    console.error('Error publishing content in Cloudflare Worker:', err);
    return c.json(
      {
        success: false,
        error: err.message || 'Failed to publish content to decentralized network',
      },
      500
    );
  }
});

contentRoutes.get('/api/content/:cid', async (c) => {
  const cid = c.req.param('cid');

  try {
    const { raw, gateway } = await raceIPFSGateways(cid, c.env);
    const torUrl = buildTorMirrorUrl(cid, c.env.TOR_ONION_GATEWAY);
    c.header('Onion-Location', torUrl);

    return c.json({
      success: true,
      data: {
        cid,
        title: raw.title || 'Untitled Dispatch',
        content: raw.content || '',
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        createdAt: raw.timestamp || new Date().toISOString(),
        publisher: {
          publicKey: raw.publisher?.pubkey || raw.publisher?.publicKey || '',
          walletAddress: raw.publisher?.walletAddress || '',
          username: raw.publisher?.username || '',
          pubkey: raw.publisher?.pubkey || raw.publisher?.publicKey || '',
          signature: raw.publisher?.signature || 'unsigned',
          sigVersion: raw.publisher?.sigVersion,
          isAnonymous: !raw.publisher?.walletAddress,
        },
        signature: raw.publisher?.signature || 'unsigned',
        mirrors: {
          ipfs: {
            url: `${gateway}/${cid}`,
            available: true,
          },
          tor: {
            url: torUrl,
            available: true,
          },
          gateway: {
            url: `https://cloudflare-ipfs.com/ipfs/${cid}`,
            available: true,
          },
        },
        recommended: 'ipfs',
        source: 'cloudflare-worker-edge-race',
        failoverGateway: gateway,
      },
    });
  } catch (err: any) {
    return c.json(
      {
        success: false,
        error: err.message || `Content with CID ${cid} could not be resolved across IPFS swarm.`,
        cid,
      },
      504
    );
  }
});

async function handleContentList(c: any) {
  const limitParam = c.req.query('limit');
  const limit = limitParam ? Math.min(parseInt(limitParam, 10) || 20, 50) : 20;

  try {
    if (c.env.DATABASE_URL) {
      const records = await getRecentContentFromDB(c.env, limit);
      return c.json({ success: true, data: records });
    }

    return c.json({
      success: true,
      data: [],
      message: 'Database not attached; content discovery is decentralized via IPFS hashes.',
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
}

contentRoutes.get('/api/content', handleContentList);
contentRoutes.get('/api/discovery', handleContentList);

contentRoutes.get('/api/discovery/stats', async (c) => {
  try {
    if (c.env.DATABASE_URL) {
      const records = await getRecentContentFromDB(c.env, 100);
      const categoryCounts: Record<string, number> = {};
      for (const item of records) {
        const tags = Array.isArray(item.tags) ? item.tags : [];
        for (const tag of tags) {
          const normalized = typeof tag === 'string' ? tag.toLowerCase().trim() : '';
          if (normalized) {
            categoryCounts[normalized] = (categoryCounts[normalized] || 0) + 1;
          }
        }
      }
      const categories = Object.entries(categoryCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([category, count]) => ({ category, count }));

      return c.json({
        success: true,
        data: {
          totalContent: records.length,
          categories,
        },
      });
    }

    return c.json({
      success: true,
      data: { totalContent: 0, categories: [] },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

contentRoutes.get('/api/manifests', async (c) => {
  const limitParam = c.req.query('limit');
  const limit = limitParam ? Math.min(parseInt(limitParam, 10) || 20, 50) : 20;

  try {
    if (c.env.DATABASE_URL) {
      const records = await getRecentContentFromDB(c.env, limit);
      const mapped = records.map((item: any) => ({
        id: item.cid,
        cid: item.cid,
        title: item.title,
        tags: item.tags || [],
        publisher: item.publisherPubKey || '',
        publisherPubKey: item.publisherPubKey || '',
        createdAt: item.createdAt,
        created_at: item.createdAt,
        mirrors: item.mirrors || [],
      }));
      return c.json({ success: true, data: mapped });
    }

    return c.json({ success: true, data: [] });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});
