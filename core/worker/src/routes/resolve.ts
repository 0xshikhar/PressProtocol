import { Hono } from 'hono';
import { validateImageUpload } from '../lib/limits';
import { PUBLIC_GATEWAYS } from '../services/gateways';
import { PinataService } from '../services/pinata';
import { Env } from '../types';

export const resolveRoutes = new Hono<{ Bindings: Env }>();

resolveRoutes.get('/api/resolve/:cid', async (c) => {
  const cid = c.req.param('cid');
  return c.json({
    success: true,
    cid,
    resolvedAt: new Date().toISOString(),
    primaryGateway: `https://cloudflare-ipfs.com/ipfs/${cid}`,
    pinataGateway: `https://gateway.pinata.cloud/ipfs/${cid}`,
    ipfsUri: `ipfs://${cid}`,
  });
});

resolveRoutes.get('/api/mirrors/:cid/health', async (c) => {
  const cid = c.req.param('cid');
  const results = await Promise.allSettled(
    PUBLIC_GATEWAYS.map(async (gw) => {
      const start = Date.now();
      const res = await fetch(`${gw}/${cid}`, { method: 'HEAD' });
      return {
        gateway: gw,
        available: res.ok,
        status: res.status,
        latencyMs: Date.now() - start,
      };
    })
  );

  const mirrors = results.map((r, i) => {
    if (r.status === 'fulfilled') {
      return r.value;
    }
    return {
      gateway: PUBLIC_GATEWAYS[i],
      available: false,
      status: 0,
      latencyMs: null,
    };
  });

  return c.json({
    success: true,
    cid,
    mirrors,
  });
});

resolveRoutes.post('/api/identity', async (c) => {
  try {
    const body = await c.req.json<{ publicKey?: string; walletAddress?: string }>();
    return c.json({
      success: true,
      data: {
        publicKey: body.publicKey || 'anon',
        registeredAt: new Date().toISOString(),
        network: 'cloudflare-edge',
      },
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 400);
  }
});

resolveRoutes.post('/api/upload/image', async (c) => {
  try {
    const formData = await c.req.formData();
    const file = formData.get('file') ?? formData.get('image');
    const invalid = validateImageUpload(file);
    if (invalid) return c.json({ success: false, error: invalid }, 400);
    const upload = new FormData();
    upload.append('file', file as File);
    const pinata = new PinataService(c.env);
    const result = await pinata.pinFile(upload);

    return c.json({
      success: true,
      data: result,
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});
