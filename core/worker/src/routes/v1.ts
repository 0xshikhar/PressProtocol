import { verifyPublication } from '@pressprotocol/sdk/protocol';
import { Hono } from 'hono';
import { publishRawSchema, publishSignedSchema, validationError } from '../lib/limits';
import { attributeSubmission, signWithEdgeKey } from '../lib/signing';
import { isValidCID } from '../lib/validation';
import { PUBLIC_GATEWAYS, raceIPFSGateways } from '../services/gateways';
import { PinataService } from '../services/pinata';
import { Env } from '../types';

export const v1Routes = new Hono<{ Bindings: Env }>();

v1Routes.post('/api/v1/publish/raw', async (c) => {
  try {
    const parsed = publishRawSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationError(c, parsed.error);
    const body = parsed.data;

    const title = body.title;
    const content = body.content;
    const tags = Array.isArray(body.tags) ? body.tags : [];
    const timestamp = new Date().toISOString();
    const appBaseUrl = c.env.PUBLIC_APP_URL || 'https://pressprotocol.com';

    const attribution = await signWithEdgeKey({ title, tags, timestamp, content }, c.env.EDGE_SIGNING_KEY);

    const pinata = new PinataService(c.env);
    const pinResult = await pinata.pinJSON(
      title,
      content,
      tags,
      {
        pubkey: attribution.pubkey,
        signature: attribution.signature,
        ...(attribution.sigVersion ? { sigVersion: attribution.sigVersion } : {}),
      },
      timestamp
    );

    const shareUrl = `${appBaseUrl.replace(/\/+$/, '')}/read/${pinResult.cid}`;
    const gatewayUrl = `https://cloudflare-ipfs.com/ipfs/${pinResult.cid}`;

    return c.json(
      {
        success: true,
        cid: pinResult.cid,
        title,
        tags,
        timestamp,
        signatureStatus: attribution.status,
        publisher: {
          publicKey: attribution.pubkey,
          signature: attribution.signature,
        },
        urls: {
          ipfs: pinResult.gatewayUrl,
          gateway: shareUrl,
          cloudflare: gatewayUrl,
        },
        proof: {
          pressprotocol: '1.0.0-sovereign',
          cid: pinResult.cid,
          title,
          tags,
          timestamp,
          publisher: {
            publicKey: attribution.pubkey,
            signature: attribution.signature,
            ...(attribution.sigVersion ? { sigVersion: attribution.sigVersion } : {}),
          },
        },
      },
      201
    );
  } catch (err: any) {
    return c.json({ success: false, error: err.message || 'Failed to publish raw content' }, 500);
  }
});

v1Routes.post('/api/v1/publish/signed', async (c) => {
  try {
    const parsed = publishSignedSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return validationError(c, parsed.error);
    const body = parsed.data;

    const title = body.title;
    const content = body.content;
    const tags = Array.isArray(body.tags) ? body.tags : [];
    const timestamp = body.timestamp;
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
        {
          success: false,
          error: 'Cryptographic signature mismatch. Client signature is invalid for the canonical payload.',
          verification: attributed.verification,
        },
        401
      );
    }
    const { pubkey, signature, sigVersion, status } = attributed.attribution;

    const pinata = new PinataService(c.env);
    const pinResult = await pinata.pinJSON(title, content, tags, { pubkey, signature, sigVersion }, timestamp);
    const shareUrl = `${appBaseUrl.replace(/\/+$/, '')}/read/${pinResult.cid}`;

    return c.json(
      {
        success: true,
        cid: pinResult.cid,
        verified: status === 'verified',
        signatureStatus: status,
        contentBound: status === 'verified',
        algorithm: 'Ed25519 (RFC 8032)',
        transports: {
          ipfs: pinResult.gatewayUrl,
          gateway: shareUrl,
          cloudflare: `https://cloudflare-ipfs.com/ipfs/${pinResult.cid}`,
        },
        proof: {
          pressprotocol: '1.0.0-sovereign',
          cid: pinResult.cid,
          title,
          tags,
          timestamp,
          publisher: {
            publicKey: pubkey,
            signature,
            sigVersion,
          },
        },
      },
      201
    );
  } catch (err: any) {
    return c.json({ success: false, error: err.message || 'Failed to publish signed content' }, 500);
  }
});

v1Routes.get('/api/v1/resolve/:cid', async (c) => {
  const cid = c.req.param('cid');
  try {
    const { raw, gateway } = await raceIPFSGateways(cid, c.env);
    const appBaseUrl = c.env.PUBLIC_APP_URL || 'https://pressprotocol.com';
    const verification = await verifyPublication({
      title: raw.title || '',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      timestamp: raw.timestamp,
      content: typeof raw.content === 'string' ? raw.content : undefined,
      publicKey: raw.publisher?.pubkey || raw.publisher?.publicKey,
      signature: raw.publisher?.signature,
      sigVersion: raw.publisher?.sigVersion,
    });

    return c.json({
      success: true,
      cid,
      title: raw.title || 'Untitled Dispatch',
      content: raw.content || '',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      timestamp: raw.timestamp || new Date().toISOString(),
      verified: verification.isValid,
      signatureStatus: verification.status,
      verification,
      resolvedVia: gateway,
      publisher: raw.publisher || {},
      urls: {
        ipfs: `${gateway}/${cid}`,
        gateway: `${appBaseUrl.replace(/\/+$/, '')}/read/${cid}`,
        cloudflare: `https://cloudflare-ipfs.com/ipfs/${cid}`,
      },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message || `Could not resolve CID ${cid}` }, 504);
  }
});

v1Routes.post('/api/v1/verify', async (c) => {
  let body: {
    cid?: string;
    title?: string;
    content?: string;
    tags?: string[];
    timestamp?: string;
    publicKey?: string;
    signature?: string;
    sigVersion?: number;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: 'Invalid JSON body' }, 400);
  }

  let article = body;
  if (body.cid && (body.content === undefined || body.title === undefined)) {
    if (!isValidCID(body.cid)) {
      return c.json({ success: false, error: 'Invalid IPFS CID format' }, 400);
    }
    try {
      const { raw } = await raceIPFSGateways(body.cid, c.env);
      article = {
        cid: body.cid,
        title: raw.title,
        content: raw.content,
        tags: raw.tags,
        timestamp: raw.timestamp,
        publicKey: body.publicKey || raw.publisher?.pubkey || raw.publisher?.publicKey,
        signature: body.signature || raw.publisher?.signature,
        sigVersion: raw.publisher?.sigVersion,
      };
    } catch (err: any) {
      return c.json({ success: false, error: err.message || `Could not resolve CID ${body.cid}` }, 504);
    }
  }

  if (typeof article.title !== 'string') {
    return c.json({ success: false, error: 'title is required (or provide a resolvable cid)' }, 400);
  }

  const verification = await verifyPublication({
    title: article.title,
    tags: Array.isArray(article.tags) ? article.tags : [],
    timestamp: article.timestamp,
    content: article.content,
    publicKey: article.publicKey,
    signature: article.signature,
    sigVersion: article.sigVersion,
  });

  return c.json({
    success: true,
    isValid: verification.isValid,
    verified: verification.isValid,
    signatureValid: verification.signatureValid,
    contentBound: verification.contentBound,
    status: verification.status,
    version: verification.version,
    algorithm: verification.algorithm,
    error: verification.error,
    cid: article.cid,
    checkedAt: new Date().toISOString(),
  });
});

v1Routes.get('/api/v1/metrics', (c) => {
  return c.json({
    success: true,
    status: 'operational',
    protocol: 'PressProtocol RFC-009',
    gateways: PUBLIC_GATEWAYS,
    timestamp: new Date().toISOString(),
  });
});
