/**
 * Split 09 §7.1 (as re-pinned in plan D3) — which shipped events notify whom, with the
 * templates. Pure. The notifier is ledger-blind, so every subject here MUST come from the
 * event payload; a notified type missing its subject throws (→ DLQ), an un-notified type
 * returns [] and the message is simply deleted.
 */
import type { Recipient } from './types.ts';

export interface ConsumedEvent {
  readonly eventId: string;
  readonly type: string;
  readonly aggregateId: string;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: string;
  readonly eventSeq: number;
}

/** Integer-only cents → "$12.34" / "-$0.05". No float ever touches an amount. */
export function fmtUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function str(payload: Record<string, unknown>, field: string, eventType: string): string {
  const v = payload[field];
  if (typeof v !== 'string' || v === '') {
    throw new Error(`${eventType} missing required payload field: ${field}`);
  }
  return v;
}

function cents(payload: Record<string, unknown>, field: string, eventType: string): number {
  const v = payload[field];
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
    throw new Error(`${eventType} missing integer payload field: ${field}`);
  }
  return v;
}

/** Split 14 §6.3's codes in the cardholder's words; anything unlisted gets the generic line. */
const DECLINE_TEXT: Readonly<Record<string, string>> = {
  insufficient_funds: 'Not enough money in your wallet.',
  card_frozen: 'This card is frozen. Unfreeze it in the app to use it.',
  card_inactive: 'Activate this card in the app before using it.',
  card_canceled: 'This card is canceled.',
  card_expired: 'This card has expired.',
  exceeds_transaction_limit: 'Over this card\'s per-purchase limit.',
  exceeds_daily_limit: 'Over this card\'s daily limit.',
  merchant_category_blocked: 'This kind of merchant is blocked on this card.',
  currency_not_supported: 'This card only pays in US dollars.',
};

function declineText(reason: string): string {
  return DECLINE_TEXT[reason] ?? 'The purchase could not be approved.';
}

export function recipientsFor(e: ConsumedEvent): readonly Recipient[] {
  const p = e.payload;
  switch (e.type) {
    case 'transfer.completed': {
      const amount = cents(p, 'amountCents', e.type);
      const sender = str(p, 'initiatorId', e.type);
      const recipient = str(p, 'counterpartyId', e.type);
      const txnId = str(p, 'transferId', e.type);
      const data = { txnId, amountCents: String(amount) };
      return [
        {
          userId: sender,
          kind: 'transfer_sent',
          urgency: 'normal',
          title: `You sent ${fmtUsd(amount)}`,
          body: typeof p.note === 'string' && p.note !== '' ? p.note : 'P2P transfer',
          data,
        },
        {
          userId: recipient,
          kind: 'transfer_received',
          urgency: 'normal',
          title: `You received ${fmtUsd(amount)}`,
          body: typeof p.note === 'string' && p.note !== '' ? p.note : 'P2P transfer',
          data,
        },
      ];
    }

    case 'topup.settled':
    case 'topup.failed':
    case 'cashout.settled':
    case 'cashout.failed':
    case 'cashout.returned': {
      const amount = cents(p, 'amountCents', e.type);
      const userId = str(p, 'userId', e.type);
      const isTopup = e.type.startsWith('topup');
      const ok = e.type.endsWith('.settled');
      const kind = isTopup
        ? ok ? 'topup_completed' : 'topup_failed'
        : ok ? 'withdrawal_completed' : 'withdrawal_failed';
      const noun = isTopup ? 'top-up' : 'withdrawal';
      return [
        {
          userId,
          kind,
          urgency: 'normal',
          title: ok ? `Your ${fmtUsd(amount)} ${noun} completed` : `Your ${fmtUsd(amount)} ${noun} failed`,
          body: ok
            ? `The money is ${isTopup ? 'in your wallet' : 'on its way to your bank'}.`
            : `Reason: ${typeof p.reasonCode === 'string' ? p.reasonCode : typeof p.returnCode === 'string' ? p.returnCode : 'unknown'}`,
          data: {
            sagaId: str(p, 'sagaId', e.type),
            amountCents: String(amount),
            ...(typeof p.txnId === 'string' ? { txnId: p.txnId } : {}),
          },
        },
      ];
    }

    case 'merchant.payment.captured': {
      const amount = cents(p, 'amountCents', e.type);
      const payer = str(p, 'payerUserId', e.type);
      const owner = str(p, 'merchantOwnerUserId', e.type); // plan D4
      const data = {
        txnId: str(p, 'transactionId', e.type),
        amountCents: String(amount),
      };
      return [
        {
          userId: payer,
          kind: 'payment_completed',
          urgency: 'normal',
          title: `You paid ${fmtUsd(amount)}`,
          body: 'Merchant payment',
          data,
        },
        {
          userId: owner,
          kind: 'payment_completed',
          urgency: 'normal',
          title: `You received a ${fmtUsd(amount)} payment`,
          body: `Net ${fmtUsd(cents(p, 'netCents', e.type))} after fees`,
          data,
        },
      ];
    }

    case 'merchant.refund.created': {
      const amount = cents(p, 'amountCents', e.type);
      return [
        {
          userId: str(p, 'payerUserId', e.type), // plan D4
          kind: 'refund_received',
          urgency: 'normal',
          title: `You were refunded ${fmtUsd(amount)}`,
          body: 'Merchant refund',
          data: { refundId: str(p, 'refundId', e.type), amountCents: String(amount) },
        },
      ];
    }

    case 'merchant.payout.paid': {
      const amount = cents(p, 'amountCents', e.type);
      return [
        {
          userId: str(p, 'ownerUserId', e.type), // plan D4
          kind: 'withdrawal_completed',
          urgency: 'normal',
          title: `Your ${fmtUsd(amount)} payout was paid`,
          body: 'Merchant payout settled to your bank.',
          data: { payoutId: str(p, 'payoutId', e.type), amountCents: String(amount) },
        },
      ];
    }

    case 'request.created':
    case 'request.accepted':
    case 'request.declined': {
      const amount = cents(p, 'amountCents', e.type);
      const requester = str(p, 'requesterId', e.type);
      const payer = str(p, 'payerId', e.type);
      const data = { requestId: str(p, 'requestId', e.type), amountCents: String(amount) };
      if (e.type === 'request.created') {
        return [
          {
            userId: payer,
            kind: 'request_received',
            urgency: 'normal',
            title: `Request for ${fmtUsd(amount)}`,
            body: typeof p.note === 'string' && p.note !== '' ? p.note : 'Money request',
            data,
          },
        ];
      }
      const accepted = e.type === 'request.accepted';
      return [
        {
          userId: requester,
          kind: accepted ? 'request_accepted' : 'request_declined',
          urgency: 'normal',
          title: accepted ? `Your ${fmtUsd(amount)} request was paid` : `Your ${fmtUsd(amount)} request was declined`,
          body: accepted ? 'The money is in your wallet.' : 'The payer declined this request.',
          data,
        },
      ];
    }

    case 'risk.account_frozen': {
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: 'account_frozen',
          urgency: 'urgent',
          title: 'Your account has been frozen',
          body: 'Contact support to resolve this.',
          data: {},
        },
      ];
    }

    // Split 10's future emissions — kinds wired now, events arrive when 10 lands.
    case 'dispute.opened':
    case 'dispute.resolved': {
      const opened = e.type === 'dispute.opened';
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: opened ? 'dispute_opened' : 'dispute_resolved',
          urgency: 'urgent',
          title: opened ? 'A dispute was opened' : 'Your dispute was resolved',
          body: opened ? 'We are investigating a transaction on your account.' : 'See the outcome in the app.',
          data: typeof p.disputeId === 'string' ? { disputeId: p.disputeId } : {},
        },
      ];
    }
    case 'reversal.posted': {
      const amount = cents(p, 'amountCents', e.type);
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: 'reversal_posted',
          urgency: 'normal',
          title: `A ${fmtUsd(amount)} reversal was posted`,
          body: 'A transaction on your account was reversed.',
          data: { amountCents: String(amount) },
        },
      ];
    }

    case 'statement.ready': {
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: 'statement_ready',
          urgency: 'normal',
          title: `Your ${str(p, 'period', e.type)} statement is ready`,
          body: 'Download it from the statements screen.',
          data: { statementId: str(p, 'statementId', e.type), period: str(p, 'period', e.type) },
        },
      ];
    }

    // Split 14 (plan D9): card decisions and card refunds. The merchant name went through the
    // card webhook's Luhn scan before it was stored; the data map carries ids and cents only.
    case 'card.authorization.approved':
    case 'card.authorization.declined': {
      const amount = cents(p, 'amountCents', e.type);
      const merchant = str(p, 'merchantName', e.type);
      const approved = e.type === 'card.authorization.approved';
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: approved ? 'card_authorized' : 'card_declined',
          urgency: 'normal',
          title: approved ? `${fmtUsd(amount)} at ${merchant}` : `Card declined: ${fmtUsd(amount)} at ${merchant}`,
          body: approved ? 'Card purchase pending' : declineText(str(p, 'reason', e.type)),
          data: {
            authorizationId: str(p, 'authorizationId', e.type),
            cardId: str(p, 'cardId', e.type),
            amountCents: String(amount),
          },
        },
      ];
    }
    case 'card.refund.posted': {
      const amount = cents(p, 'amountCents', e.type);
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: 'refund_received',
          urgency: 'normal',
          title: `You were refunded ${fmtUsd(amount)}`,
          body: `Card refund from ${str(p, 'merchantName', e.type)}`,
          data: { txnId: str(p, 'txnId', e.type), cardId: str(p, 'cardId', e.type), amountCents: String(amount) },
        },
      ];
    }

    // Split 16 (plan D18): the network's answers on a cardholder dispute. Ids and cents only.
    case 'card.issuer_chargeback.filed': {
      const amount = cents(p, 'amountCents', e.type);
      const toWallet = cents(p, 'walletCents', e.type);
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: 'card_chargeback_credited',
          urgency: 'normal',
          title: `Your ${fmtUsd(amount)} dispute was filed with the card network`,
          body:
            toWallet > 0
              ? `${fmtUsd(toWallet)} was credited to your wallet while the merchant responds`
              : 'It cancels what your wallet still owed for this purchase',
          data: {
            chargebackId: str(p, 'chargebackId', e.type),
            disputeId: str(p, 'disputeId', e.type),
            txnId: str(p, 'txnId', e.type),
            amountCents: String(amount),
          },
        },
      ];
    }
    case 'card.issuer_chargeback.represented': {
      const amount = cents(p, 'amountCents', e.type);
      return [
        {
          userId: str(p, 'userId', e.type),
          kind: 'card_chargeback_represented',
          urgency: 'normal',
          title: `The merchant contested your dispute`,
          body: `The card network returned ${fmtUsd(amount)} to the merchant`,
          data: {
            chargebackId: str(p, 'chargebackId', e.type),
            disputeId: str(p, 'disputeId', e.type),
            txnId: str(p, 'txnId', e.type),
            amountCents: String(amount),
          },
        },
      ];
    }

    default:
      return []; // not a notified type — the message is deleted, nothing recorded
  }
}
