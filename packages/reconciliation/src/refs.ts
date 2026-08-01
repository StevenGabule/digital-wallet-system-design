import { createHash } from 'node:crypto';
import type { NormalizedRecord } from './types.ts';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * §6.4 layer 3 — every ledger ref this split creates is DERIVED, never generated:
 *   'settle'     → subject = expectation.ref_id
 *   'suspense'   → subject = record.record_sha256 + ':' + ('unmatched' | 'fee' | 'delta')
 *   'resolution' → subject = break.id + ':' + action
 * Same subject, same ref, forever — which is what makes the recon_postings
 * primary key an idempotence guard instead of a log.
 */
export function deriveReconRef(kind: 'settle' | 'suspense' | 'resolution', subject: string): string {
  return `rcn_${sha256(`${kind}:${subject}`).slice(0, 24)}`;
}

/**
 * §6.4 layer 2 — the record hash is over the NORMALIZED fields, not the raw line,
 * so cosmetic reformatting between an original and an amended file does not defeat
 * dedupe. seqInFile and raw are deliberately excluded: the same movement reported
 * at a different position (or with cosmetic raw differences) is the same record.
 */
export function recordSha256(r: Omit<NormalizedRecord, 'seqInFile' | 'raw'>): string {
  return sha256(
    JSON.stringify([
      r.railReference ?? null,
      r.batchReference ?? null,
      r.direction,
      r.grossAmountCents,
      r.feeCents,
      r.netAmountCents,
      r.currency,
      r.effectiveDate,
      r.recordType,
      r.returnCode ?? null,
      r.counterpartyRef ?? null,
    ]),
  );
}
