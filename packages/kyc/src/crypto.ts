/**
 * Split 03 §6.3 — KMS envelope encryption and deterministic fingerprints.
 *
 * AAD = `${subjectId}|${attempt}|${kind}|v${encVersion}` so a ciphertext copied into another
 * subject's row fails to decrypt rather than silently impersonating. The plaintext DEK is
 * zeroed after use and never leaves the request.
 *
 * There is NO plaintext fallback path in this file — KMS down means
 * `EncryptionUnavailableError`, nothing stored.
 */
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { DecryptCommand, GenerateDataKeyCommand } from '@aws-sdk/client-kms';
import { getConfig, kms } from '@app/config';
import { canonicalJson, log } from '@app/core';
import { EncryptionUnavailableError } from './errors.ts';

export interface Envelope {
  encVersion: number;
  kmsKeyId: string;
  dekWrapped: Buffer;
  iv: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
}

export const ENC_VERSION = 1;

export function envelopeAad(
  subjectId: string,
  attempt: number,
  kind: 'cip' | 'kyb_owner',
  encVersion: number = ENC_VERSION,
): Buffer {
  return Buffer.from(`${subjectId}|${attempt}|${kind}|v${encVersion}`, 'utf8');
}

export async function encryptEnvelope(payload: unknown, aad: Buffer): Promise<Envelope> {
  let dek: Buffer;
  let wrapped: Buffer;
  let keyId: string;
  try {
    const out = await kms().send(
      new GenerateDataKeyCommand({ KeyId: getConfig().kyc.kmsKeyAlias, KeySpec: 'AES_256' }),
    );
    if (out.Plaintext === undefined || out.CiphertextBlob === undefined || out.KeyId === undefined) {
      throw new Error('GenerateDataKey returned an incomplete response');
    }
    dek = Buffer.from(out.Plaintext);
    wrapped = Buffer.from(out.CiphertextBlob);
    keyId = out.KeyId;
  } catch (e) {
    throw new EncryptionUnavailableError(e);
  }

  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', dek, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(canonicalJson(payload), 'utf8')),
      cipher.final(),
    ]);
    return {
      encVersion: ENC_VERSION,
      kmsKeyId: keyId,
      dekWrapped: wrapped,
      iv,
      authTag: cipher.getAuthTag(),
      ciphertext,
    };
  } finally {
    dek.fill(0);
  }
}

/**
 * Every decrypt writes an access record (structured log line until 13's audit store exists —
 * plan §4): subjectId + purpose only, never a payload field.
 */
export async function decryptEnvelope(
  env: Envelope,
  aad: Buffer,
  audit: { subjectId: string; purpose: string },
): Promise<unknown> {
  let dek: Buffer;
  try {
    const out = await kms().send(new DecryptCommand({ CiphertextBlob: env.dekWrapped }));
    if (out.Plaintext === undefined) throw new Error('Decrypt returned no plaintext');
    dek = Buffer.from(out.Plaintext);
  } catch (e) {
    throw new EncryptionUnavailableError(e);
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, env.iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(env.authTag);
    // Throws on AAD mismatch or any tamper — a hard error, alarmed by the caller, never a
    // degraded "screen with an empty name".
    const plaintext = Buffer.concat([decipher.update(env.ciphertext), decipher.final()]);
    log.info({ subjectId: audit.subjectId, purpose: audit.purpose }, 'cip decrypt');
    return JSON.parse(plaintext.toString('utf8'));
  } finally {
    dek.fill(0);
  }
}

// ── Deterministic fingerprints (§6.3) ─────────────────────────────────────────────────────

function hmac(input: string): Buffer {
  return createHmac('sha256', getConfig().kyc.fingerprintKey).update(input, 'utf8').digest();
}

/** Over the normalized ID value: type-tagged, non-alphanumerics stripped, uppercased. */
export function govIdFingerprint(idType: string, value: string): Buffer {
  return hmac(`${idType}|${value.replace(/[^0-9a-z]/gi, '').toUpperCase()}`);
}

/** Over `upper(NFKD(name))|dob|country` — also the screening cache key. */
export function nameFingerprint(fullName: string, dateOfBirth: string, country: string): Buffer {
  return hmac(`${fullName.normalize('NFKD').toUpperCase()}|${dateOfBirth}|${country}`);
}

/** External counterparties: normalized holder name + routing tag (spec §6.5 cache key). */
export function externalPartyFingerprint(name: string, routingTag: string): Buffer {
  return hmac(`${name.normalize('NFKD').toUpperCase().replace(/\s+/g, ' ').trim()}|${routingTag}`);
}
