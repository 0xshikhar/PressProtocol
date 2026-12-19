import { signAsNode } from '../lib/node-identity.js';
import { storageService } from './StorageService.js';
import { torService } from './TorService.js';
import { calculateDeterministicCIDv1 } from '../lib/cid.js';

/**
 * Lowercases ASCII characters A-Z only so output length and UTF-16 indices remain identical
 * to the original string (avoiding Unicode case-expansion offset drift such as 'İ').
 */
function toAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/**
 * Strips HTML tags safely using character-level scanning while preserving literal '<' symbols
 * and handling HTML comments without attribute-quote state corruption.
 *
 * @param html - Raw HTML string to be stripped of tags.
 * @returns Cleaned text content with HTML tags removed.
 */
function stripHtmlTags(html: string): string {
  let text = '';

  for (let i = 0; i < html.length; i++) {
    if (html[i] !== '<') {
      text += html[i];
      continue;
    }
    if (html.startsWith('<!--', i)) {
      const closeComment = html.indexOf('-->', i + 4);
      if (closeComment === -1) {
        text += html.slice(i);
        break;
      }
      text += ' ';
      i = closeComment + 2;
      continue;
    }
    const next = html[i + 1] ?? '';
    if (!/[a-zA-Z\/!_?]/.test(next)) {
      text += '<';
      continue;
    }
    let j = i + 1;
    let quoteChar: string | null = null;
    let closed = false;
    while (j < html.length) {
      const c = html[j];
      if (quoteChar) {
        if (c === quoteChar) quoteChar = null;
      } else if (c === '"' || c === "'") {
        quoteChar = c;
      } else if (c === '>') {
        closed = true;
        break;
      }
      j++;
    }
    if (!closed) {
      text += html.slice(i);
      break;
    }
    text += ' ';
    i = j;
  }
  return text;
}

/**
 * Strips script tags and their inner content deterministically without regular expressions.
 * Handles spaced closing tags (e.g., '</script >') and unclosed scripts.
 *
 * @param html - HTML string potentially containing script elements.
 * @returns Object containing the cleaned HTML content and the count of purged script tags.
 */
function stripScriptTags(html: string): { content: string; count: number } {
  let count = 0;
  let result = html;
  let lower = toAsciiLower(result);
  let startIdx = lower.indexOf('<script');
  while (startIdx !== -1) {
    const endTagIdx = lower.indexOf('</script', startIdx);
    if (endTagIdx === -1) {
      result = result.slice(0, startIdx);
      count++;
      break;
    }
    const closeAngle = lower.indexOf('>', endTagIdx);
    if (closeAngle === -1) {
      result = result.slice(0, startIdx);
      count++;
      break;
    }
    result = result.slice(0, startIdx) + result.slice(closeAngle + 1);
    count++;
    lower = toAsciiLower(result);
    startIdx = lower.indexOf('<script');
  }
  return { content: result, count };
}

/**
 * Removes `<img ...>` tags matching any case-insensitive attribute/URL marker in linear time (ReDoS-safe).
 */
function stripImgElementsMatching(html: string, markers: readonly string[]): { content: string; count: number } {
  let out = '';
  let count = 0;
  let pos = 0;
  const lower = toAsciiLower(html);

  while (pos < html.length) {
    const start = lower.indexOf('<img', pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    const nextChar = lower[start + 4] ?? '';
    if (nextChar !== '' && !/[\s/>]/.test(nextChar)) {
      out += html.slice(pos, start + 4);
      pos = start + 4;
      continue;
    }

    let end = start + 4;
    let quote: string | null = null;
    let closed = false;
    while (end < html.length) {
      const ch = html[end];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        closed = true;
        end++;
        break;
      }
      end++;
    }

    if (!closed) {
      out += html.slice(pos);
      break;
    }

    const tagLower = lower.slice(start, end);
    if (markers.some((m) => tagLower.includes(toAsciiLower(m)))) {
      out += html.slice(pos, start);
      count++;
    } else {
      out += html.slice(pos, end);
    }
    pos = end;
  }

  return { content: out, count };
}

/**
 * Extracts text inside the first matching heading tag (e.g. `h1`) in linear time (ReDoS-safe).
 */
function extractFirstHeadingText(html: string, tagName: string): string | undefined {
  const lower = toAsciiLower(html);
  const normalizedTag = toAsciiLower(tagName);
  const openToken = `<${normalizedTag}`;
  const closeToken = `</${normalizedTag}>`;
  let cursor = 0;

  while (cursor < lower.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start === -1) return undefined;
    const afterName = lower[start + openToken.length] ?? '';
    if (afterName !== '>' && !/\s/.test(afterName)) {
      cursor = start + openToken.length;
      continue;
    }
    const openEnd = lower.indexOf('>', start + openToken.length);
    if (openEnd === -1) return undefined;
    const closeStart = lower.indexOf(closeToken, openEnd + 1);
    if (closeStart === -1) return undefined;
    return stripHtmlTags(html.slice(openEnd + 1, closeStart)).trim();
  }
  return undefined;
}

export interface MediumIngestInput {
  url?: string;
  title?: string;
  content: string; // HTML or Markdown
  author?: string;
  tags?: string[];
}

export interface SubstackIngestInput {
  url?: string;
  title?: string;
  subtitle?: string;
  content: string; // HTML or Markdown
  author?: string;
  tags?: string[];
  audioEnclosureUrl?: string;
}

export interface MirrorResult {
  success: boolean;
  cid: string;
  title: string;
  platform: 'medium' | 'substack' | 'generic';
  canonicalUrl?: string;
  cleansedContent: string;
  sanitizedTrackerCount: number;
  wordCount: number;
  tags: string[];
  proof: {
    pressprotocol: string;
    cid: string;
    title: string;
    tags: string[];
    timestamp: string;
    publisher: {
      publicKey: string;
      signature: string;
    };
    metadata: {
      sourcePlatform: string;
      originalUrl?: string;
      cleansedTrackers: number;
    };
  };
  ipfsUrl: string;
  torUrl?: string;
}

export class SovereignMirrorService {
  /**
   * Cleanses commercial surveillance trackers from HTML or Markdown:
   * 1. 1x1 tracking GIFs and beacon pixels (stat?event=..., email_open_tracking)
   * 2. Medium redirect tracking links (/m/global-identity?redirectUrl=...)
   * 3. Surveillance query parameters (utm_*, source=rss-*, gi=*, trackingId=*, token=*)
   * 4. Surveillance script tags and beacons
   */
  public cleanseSurveillanceTrackers(raw: string): { cleansed: string; trackersRemoved: number } {
    let content = raw;
    let trackersRemoved = 0;

    // 1. Remove 1x1 tracking pixels and beacons (ReDoS-safe linear scan)
    const pixelPurge = stripImgElementsMatching(content, [
      'stat?event=',
      'open_tracking',
      'tracking_pixel',
      '_stat',
      '_open',
    ]);
    trackersRemoved += pixelPurge.count;
    content = pixelPurge.content;

    // Also match generic 1x1 images
    const generic1x1Purge = stripImgElementsMatching(content, [
      'width="1"',
      "width='1'",
      'height="1"',
      "height='1'",
    ]);
    trackersRemoved += generic1x1Purge.count;
    content = generic1x1Purge.content;

    // 2. Unwrap Medium redirect tracking URLs: https://medium.com/m/global-identity?redirectUrl=<URL>
    const mediumRedirectRegex = /https?:\/\/medium\.com\/m\/global-identity\?redirectUrl=([^"'\s)>]+)/gi;
    const redirectMatches = content.match(mediumRedirectRegex);
    if (redirectMatches) {
      trackersRemoved += redirectMatches.length;
      content = content.replace(mediumRedirectRegex, (_, encoded) => {
        try {
          return decodeURIComponent(encoded);
        } catch {
          return encoded;
        }
      });
    }

    // 3. Strip surveillance query parameters from links
    // utm_source, utm_medium, utm_campaign, utm_term, utm_content, source=rss-*, gi=*, trackingId=*
    const trackingParamRegex = /([?&])(?:utm_[a-z0-9_]+(?:=[^&"'\s)]*)?|source=rss-[^&"'\s)]*|gi=[^&"'\s)]*|trackingId=[^&"'\s)]*|token=[^&"'\s)]*)(?:&|$)/gi;
    let paramMatches = content.match(trackingParamRegex);
    while (paramMatches && paramMatches.length > 0) {
      trackersRemoved += paramMatches.length;
      content = content.replace(trackingParamRegex, (match, prefix) => {
        return prefix === '?' ? '?' : '';
      });
      content = content.replace(/\?&/g, '?');
      content = content.replace(/[?&](["'\s)>]|$)/g, '$1');
      paramMatches = content.match(trackingParamRegex);
    }

    // 4. Strip commercial tracker scripts deterministically without regex
    const scriptPurge = stripScriptTags(content);
    trackersRemoved += scriptPurge.count;
    content = scriptPurge.content;

    return {
      cleansed: content.trim(),
      trackersRemoved,
    };
  }

  /**
   * Mirrors a Medium post into a permanent, tracker-free PressProtocol publication.
   */
  public async mirrorMediumArticle(input: MediumIngestInput): Promise<MirrorResult> {
    const { cleansed, trackersRemoved } = this.cleanseSurveillanceTrackers(input.content);
    
    // Extract title if missing
    let title = input.title;
    if (!title) {
      title = extractFirstHeadingText(input.content, 'h1') || 'Medium Sovereign Archive';
    }

    const tags = input.tags && input.tags.length > 0 ? input.tags : ['medium-mirror', 'sovereign'];
    
    // Determine keypair
    const timestamp = new Date().toISOString();
    const nodeSig = await signAsNode({ title, tags, timestamp, content: cleansed });
    const pubKey = nodeSig.pubkey;
    const signature = nodeSig.signature;
    const deterministicCID = calculateDeterministicCIDv1(cleansed);

    // Save to storage
    const storageResult = await storageService.uploadContent(
      title,
      cleansed,
      tags,
      { pubkey: pubKey, signature },
      timestamp
    );

    const finalCID = storageResult.cid || deterministicCID;
    const onionAddress = await torService.getSelfOnionAddress();

    const proof = {
      pressprotocol: '1.0.0-sovereign',
      cid: finalCID,
      title,
      tags,
      timestamp,
      publisher: {
        publicKey: pubKey,
        signature,
      },
      metadata: {
        sourcePlatform: 'medium',
        originalUrl: input.url,
        cleansedTrackers: trackersRemoved,
      },
    };

    const cleanText = stripHtmlTags(cleansed).replace(/\s+/g, ' ').trim();
    const wordCount = cleanText ? cleanText.split(/\s+/).length : 0;

    return {
      success: true,
      cid: finalCID,
      title,
      platform: 'medium',
      canonicalUrl: input.url,
      cleansedContent: cleansed,
      sanitizedTrackerCount: trackersRemoved,
      wordCount,
      tags,
      proof,
      ipfsUrl: `https://ipfs.io/ipfs/${finalCID}`,
      torUrl: onionAddress ? `http://${onionAddress}/read/${finalCID}` : undefined,
    };
  }

  /**
   * Mirrors a Substack post into a permanent, tracker-free PressProtocol publication.
   */
  public async mirrorSubstackPost(input: SubstackIngestInput): Promise<MirrorResult> {
    const { cleansed, trackersRemoved } = this.cleanseSurveillanceTrackers(input.content);

    let title = input.title;
    if (!title) {
      title = extractFirstHeadingText(input.content, 'h1') || 'Substack Sovereign Archive';
    }

    const tags = input.tags && input.tags.length > 0 ? input.tags : ['substack-mirror', 'sovereign'];

    const timestamp = new Date().toISOString();
    const nodeSig = await signAsNode({ title, tags, timestamp, content: cleansed });
    const pubKey = nodeSig.pubkey;
    const signature = nodeSig.signature;
    const deterministicCID = calculateDeterministicCIDv1(cleansed);

    const storageResult = await storageService.uploadContent(
      title,
      cleansed,
      tags,
      { pubkey: pubKey, signature },
      timestamp
    );

    const finalCID = storageResult.cid || deterministicCID;
    const onionAddress = await torService.getSelfOnionAddress();

    const proof = {
      pressprotocol: '1.0.0-sovereign',
      cid: finalCID,
      title,
      tags,
      timestamp,
      publisher: {
        publicKey: pubKey,
        signature,
      },
      metadata: {
        sourcePlatform: 'substack',
        originalUrl: input.url,
        cleansedTrackers: trackersRemoved,
      },
    };

    const cleanText = stripHtmlTags(cleansed).replace(/\s+/g, ' ').trim();
    const wordCount = cleanText ? cleanText.split(/\s+/).length : 0;

    return {
      success: true,
      cid: finalCID,
      title,
      platform: 'substack',
      canonicalUrl: input.url,
      cleansedContent: cleansed,
      sanitizedTrackerCount: trackersRemoved,
      wordCount,
      tags,
      proof,
      ipfsUrl: `https://ipfs.io/ipfs/${finalCID}`,
      torUrl: onionAddress ? `http://${onionAddress}/read/${finalCID}` : undefined,
    };
  }
}

export const sovereignMirrorService = new SovereignMirrorService();
