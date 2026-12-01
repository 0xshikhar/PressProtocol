import { Env } from '../types';

export const PUBLIC_GATEWAYS = [
  'https://ipfs.filebase.io/ipfs',
  'https://4everland.io/ipfs',
  'https://nftstorage.link/ipfs',
  'https://gateway.pinata.cloud/ipfs',
  'https://ipfs.io/ipfs',
  'https://dweb.link/ipfs',
];

export async function raceIPFSGateways(cid: string, env: Env): Promise<{ raw: any; gateway: string }> {
  const dedicatedGateway = env.PINATA_GATEWAY_URL?.replace(/\/+$/, '');
  const gateways = Array.from(
    new Set(
      [
        dedicatedGateway,
        env.IPFS_GATEWAY_URL ? env.IPFS_GATEWAY_URL.replace(/\/+$/, '') : null,
        ...PUBLIC_GATEWAYS,
      ].filter(Boolean) as string[]
    )
  );

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  const fetchPromises = gateways.map(async (gw) => {
    const targetUrl = `${gw}/${cid}`;
    const headers: Record<string, string> = {
      Accept: 'application/json, text/html, text/plain, */*',
      'User-Agent': 'PressProtocol-Edge/1.0.6 (Decentralized Publishing Gateway; +https://pressprotocol.com)',
    };

    if (gw === dedicatedGateway && env.PINATA_GATEWAY_TOKEN) {
      headers['x-pinata-gateway-token'] = env.PINATA_GATEWAY_TOKEN;
    }

    if (env.PINATA_JWT && new URL(gw).hostname === 'gateway.pinata.cloud') {
      headers['Authorization'] = `Bearer ${env.PINATA_JWT}`;
    }

    const res = await fetch(targetUrl, {
      signal: controller.signal,
      headers,
    });

    if (!res.ok) {
      throw new Error(`Gateway ${gw} returned HTTP ${res.status}`);
    }

    const text = await res.text();
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {
        title: 'Preserved Sovereign Document',
        content: text,
        tags: ['ipfs-raw'],
        timestamp: new Date().toISOString(),
        publisher: {
          pubkey: '',
          signature: 'unsigned',
        },
      };
    }

    return { raw: parsed, gateway: gw };
  });

  try {
    const result = await Promise.any(fetchPromises);
    clearTimeout(timeoutId);
    controller.abort();
    return result;
  } catch (err: any) {
    clearTimeout(timeoutId);
    const details = err?.errors?.map((e: any) => e.message || String(e)).join('; ') || err.message;
    throw new Error(`All IPFS gateways failed to resolve CID ${cid}: ${details}`);
  }
}
