/**
 * Split 08 plan D6 — payee resolution composed from shipped pieces: handle/phone ride 02's
 * directory, a direct userId is validated against the wallet it must have. Any miss is the
 * create-side `404 payee_not_found` (§5) — 02's own transfer path keeps `recipient_not_found`.
 */
import { AppError } from '@app/core';
import { query } from '@app/db';
import { postgresWalletDirectory } from '@app/ledger';
import type { PayeeIdentifier } from './types.ts';

const notFound = (): AppError =>
  new AppError({ code: 'payee_not_found', httpStatus: 404, message: 'no such payee' });

export async function resolvePayee(identifier: PayeeIdentifier): Promise<{ userId: string }> {
  if ('userId' in identifier) {
    const { rows } = await query(
      `SELECT 1 FROM accounts WHERE kind = 'user_wallet' AND owner_id = $1 AND currency = 'USD'`,
      [identifier.userId],
    );
    if (rows.length === 0) throw notFound();
    return { userId: identifier.userId };
  }
  const resolved =
    'handle' in identifier
      ? await postgresWalletDirectory.resolveByHandle(identifier.handle)
      : await postgresWalletDirectory.resolveByPhone(identifier.phone);
  if (resolved === null) throw notFound();
  return { userId: resolved.userId };
}
