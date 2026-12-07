/**
 * 14 plan V8 — the stand-in processors' token is keyed. The card id is public (every card
 * response carries it), so a token derived from the id alone is one anyone can compute.
 */
import { createHash } from 'node:crypto';
import { disposeConfig, initConfig } from '@app/config';
import { afterEach, describe, expect, it } from 'vitest';
import { LogCardIssuingProcessor, SimulatedCardIssuingProcessor } from '../src/processor.ts';

const ENV: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgres://wallet:wallet@127.0.0.1:55433/wallet',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  QR_SIGNING_SECRET: 'x'.repeat(32),
  KYC_FINGERPRINT_KEY: 'x'.repeat(32),
  RAIL_WEBHOOK_SECRET: 'x'.repeat(32),
  CARD_ISSUING_WEBHOOK_SECRET: 'a'.repeat(32),
};
const REQ = { cardId: 'crd_0123456789abcdef', userId: 'usr_0123456789abcdef', form: 'virtual' as const };

/** The pre-V8 derivation: sha256 of the card id and nothing else. */
function unkeyedToken(cardId: string): string {
  const B32 = '0123456789abcdefghjkmnpqrstvwxyz';
  let token = '';
  for (const b of createHash('sha256').update(cardId).digest().subarray(4, 28)) token += B32.charAt(b & 31);
  return `ictok_${token}`;
}

afterEach(async () => {
  await disposeConfig();
});

describe('processor tokens (14 plan V8)', () => {
  it('are stable per card id, so a retried provision returns the card it already made', async () => {
    await initConfig(ENV);
    const first = await new LogCardIssuingProcessor().provisionCard(REQ);
    expect(await new LogCardIssuingProcessor().provisionCard(REQ)).toEqual(first);
    expect(first.processorToken).toMatch(/^ictok_[0-9a-hjkmnp-tv-z]{24}$/);
  });

  it('cannot be computed from the public card id: they depend on the server secret', async () => {
    await initConfig(ENV);
    const keyed = (await new LogCardIssuingProcessor().provisionCard(REQ)).processorToken;
    expect(keyed).not.toBe(unkeyedToken(REQ.cardId));
    await disposeConfig();
    await initConfig({ ...ENV, CARD_ISSUING_WEBHOOK_SECRET: 'b'.repeat(32) });
    expect((await new SimulatedCardIssuingProcessor().provisionCard(REQ)).processorToken).not.toBe(keyed);
  });
});
