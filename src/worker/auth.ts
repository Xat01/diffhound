import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { DEFAULT_GITHUB_API_URL, type FetchFn } from '../github/api.js';

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;
const MAX_KEY_CACHE_ENTRIES = 4;
const privateKeyCache = new Map<string, KeyObject>();

function getOrCreatePrivateKey(normalizedPem: string): KeyObject {
  const cached = privateKeyCache.get(normalizedPem);
  if (cached) {
    return cached;
  }
  const keyObject = createPrivateKey(normalizedPem);
  if (privateKeyCache.size >= MAX_KEY_CACHE_ENTRIES) {
    const oldestKey = privateKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      privateKeyCache.delete(oldestKey);
    }
  }
  privateKeyCache.set(normalizedPem, keyObject);
  return keyObject;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function toBase64Url(input: string | Uint8Array): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function verifyWebhookSignature(
  rawBody: Uint8Array<ArrayBuffer>,
  signatureHeader: string | null,
  webhookSecret: string,
): Promise<boolean> {
  if (!signatureHeader || webhookSecret.length === 0) {
    return false;
  }

  const match = signatureHeader.trim().match(SIGNATURE_RE);
  if (!match || match[1] === undefined) {
    return false;
  }

  const sigBytes = hexToBytes(match[1]);
  const keyBytes = new TextEncoder().encode(webhookSecret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  // crypto.subtle.verify performs constant-time HMAC verification internally.
  return crypto.subtle.verify('HMAC', cryptoKey, sigBytes, rawBody);
}

export function createAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const trimmedAppId = appId.trim();
  if (trimmedAppId.length === 0) {
    throw new Error('Missing GitHub App ID.');
  }
  const normalizedPem = privateKeyPem.replace(/\\n/g, '\n').trim();
  if (normalizedPem.length === 0) {
    throw new Error('Missing GitHub App private key PEM.');
  }

  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  // Backdate iat by 60s for clock drift; keep exp <= 10 min per GitHub spec.
  const payload = toBase64Url(
    JSON.stringify({
      iat: nowSeconds - 60,
      exp: nowSeconds + 540,
      iss: trimmedAppId,
    }),
  );
  const signingInput = `${header}.${payload}`;

  const keyObject = getOrCreatePrivateKey(normalizedPem);
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = toBase64Url(signer.sign(keyObject));

  return `${signingInput}.${signature}`;
}

export interface CreateInstallationTokenOptions {
  apiBaseUrl?: string;
  fetchFn?: FetchFn;
}

export async function createInstallationToken(
  installationId: number,
  appJwt: string,
  options?: CreateInstallationTokenOptions,
): Promise<string> {
  if (!Number.isInteger(installationId) || installationId <= 0) {
    throw new Error(`Invalid GitHub installation ID: ${installationId}`);
  }

  const baseUrl = (options?.apiBaseUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const fetchFn: FetchFn = options?.fetchFn ?? ((url, init) => fetch(url, init));

  const res = await fetchFn(`${baseUrl}/app/installations/${installationId}/access_tokens`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${appJwt}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'diffhound',
    },
  });

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.text()).trim().slice(0, 300);
    } catch {
      detail = '';
    }
    const suffix = detail.length > 0 ? `: ${detail}` : '';
    throw new Error(
      `GitHub API POST installation token failed (${res.status} ${res.statusText})${suffix}`,
    );
  }

  const data = (await res.json()) as { token?: unknown };
  if (typeof data.token !== 'string' || data.token.length === 0) {
    throw new Error('GitHub API returned an empty installation token.');
  }
  return data.token;
}
