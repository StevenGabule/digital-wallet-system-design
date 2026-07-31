/** Split 09 §3.1 — the index literals. Shards/replicas come from config, never hardcoded. */

export const TXN_INDEX_MAPPING: Readonly<Record<string, unknown>> = {
  dynamic: 'strict',
  _routing: { required: true },
  properties: {
    txn_id: { type: 'keyword' },
    wallet_id: { type: 'keyword' },
    user_id: { type: 'keyword' },
    ref_id: { type: 'keyword' },

    type: { type: 'keyword' },
    status: { type: 'keyword' },
    direction: { type: 'keyword' },

    amount_cents: { type: 'long' },
    abs_amount_cents: { type: 'long' },
    balance_after_cents: { type: 'long', index: false, doc_values: false },
    currency: { type: 'keyword' },

    counterparty: {
      properties: {
        kind: { type: 'keyword' },
        id: { type: 'keyword' },
        handle: { type: 'keyword' },
        display_name: {
          type: 'text',
          analyzer: 'note_analyzer',
          fields: { raw: { type: 'keyword', ignore_above: 128 } },
        },
      },
    },

    note: { type: 'text', analyzer: 'note_analyzer' },

    occurred_at: { type: 'date', format: 'strict_date_time' },
    indexed_at: { type: 'date', format: 'strict_date_time' },
    event_seq: { type: 'long', index: false, doc_values: false },
  },
};

export function TXN_INDEX_SETTINGS(shards: number, replicas: number): Readonly<Record<string, unknown>> {
  return {
    index: {
      number_of_shards: shards,
      number_of_replicas: replicas,
      refresh_interval: '1s',
      'sort.field': ['occurred_at', 'txn_id'],
      'sort.order': ['desc', 'desc'],
      'mapping.total_fields.limit': 60,
      max_result_window: 10_000,
    },
    analysis: {
      analyzer: {
        note_analyzer: {
          type: 'custom',
          tokenizer: 'standard',
          // porter2 added over the spec literal: its own §9.1 battery demands q=splitting
          // match "Split", which possessive-stripping alone cannot do (verified: light_english
          // leaves 'splitting' untouched; porter2 stems it).
          filter: ['lowercase', 'asciifolding', 'english_possessive_stemmer', 'english_stop', 'english_stemmer'],
        },
      },
      filter: {
        english_possessive_stemmer: { type: 'stemmer', language: 'possessive_english' },
        english_stop: { type: 'stop', stopwords: '_english_' },
        english_stemmer: { type: 'stemmer', language: 'porter2' },
      },
    },
  };
}

/** `wallet_txn-v1-2026.07` from the event's own occurred_at (§6.3: late months land right). */
export function monthlyIndexName(version: string, occurredAt: string): string {
  const d = new Date(occurredAt);
  if (Number.isNaN(d.getTime())) throw new Error(`monthlyIndexName: bad occurredAt ${occurredAt}`);
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `wallet_txn-${version}-${d.getUTCFullYear()}.${month}`;
}

export const READ_ALIAS = 'wallet_txn_read';
export const WRITE_ALIAS = 'wallet_txn_write';
