import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  createAppJwt,
  createInstallationToken,
  verifyWebhookSignature,
} from '../src/worker/auth.js';

function signWebhook(body: Uint8Array, secret: string): string {
  const digest = createHmac('sha256', secret).update(body).digest('hex');
  return `sha256=${digest}`;
}

describe('verifyWebhookSignature', () => {
  const payload = new TextEncoder().encode('{"action":"opened"}');
  const secret = 'test-webhook-secret';

  it('accepts valid sha256 signature and rejects tampered, malformed, or missing signatures', async () => {
    const validSig = signWebhook(payload, secret);
    assert.equal(await verifyWebhookSignature(payload, validSig, secret), true);

    const tampered = new TextEncoder().encode('{"action":"closed"}');
    assert.equal(await verifyWebhookSignature(tampered, validSig, secret), false);
    assert.equal(await verifyWebhookSignature(payload, 'sha256=deadbeef', secret), false);
    assert.equal(await verifyWebhookSignature(payload, null, secret), false);
    assert.equal(await verifyWebhookSignature(payload, validSig, ''), false);
  });
});

describe('createAppJwt', () => {
  it('signs valid RS256 JWTs for both PKCS#1 and PKCS#8 RSA-2048 keys (including escaped newlines)', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const pkcs1Pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pkcs8Escaped = pkcs8Pem.replace(/\n/g, '\\n');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

    for (const pem of [pkcs1Pem, pkcs8Pem, pkcs8Escaped]) {
      const jwt = createAppJwt('12345', pem, 1_700_000_000);
      const parts = jwt.split('.');
      assert.equal(parts.length, 3);

      const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
        alg: string;
        typ: string;
      };
      const body = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
        iss: string;
        iat: number;
        exp: number;
      };
      assert.equal(header.alg, 'RS256');
      assert.equal(header.typ, 'JWT');
      assert.equal(body.iss, '12345');
      assert.equal(body.iat, 1_700_000_000 - 60);
      assert.equal(body.exp, 1_700_000_000 + 540);

      const verifier = createVerify('RSA-SHA256');
      verifier.update(`${parts[0]}.${parts[1]}`);
      verifier.end();
      assert.equal(verifier.verify(pubPem, Buffer.from(parts[2]!, 'base64url')), true);
    }
  });
});

describe('createInstallationToken', () => {
  it('exchanges App JWT for installation access token and throws on non-2xx', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const token = await createInstallationToken(77, 'app.jwt.sig', {
      fetchFn: async (url, init) => {
        seenUrl = url;
        const headers = init?.headers as Record<string, string>;
        seenAuth = headers.Authorization ?? '';
        return new Response(JSON.stringify({ token: 'ghs_install_123' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(token, 'ghs_install_123');
    assert.match(seenUrl, /\/app\/installations\/77\/access_tokens$/);
    assert.equal(seenAuth, 'Bearer app.jwt.sig');

    await assert.rejects(
      () =>
        createInstallationToken(77, 'app.jwt.sig', {
          fetchFn: async () => new Response('Forbidden', { status: 403, statusText: 'Forbidden' }),
        }),
      /POST installation token failed \(403 Forbidden\)/,
    );
  });
});
