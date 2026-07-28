import {
  type AttributeValue,
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { dynamoDoc, getConfig } from '@app/config';

/** 48 hours. A CONSTANT, never an env var — a knob invites re-litigating it. */
export const IDEMPOTENCY_TTL_SECONDS = 172_800;

export interface IdempotencyRecord {
  readonly pk: string;
  readonly status: 'processing' | 'completed';
  readonly bodyHash: string;
  readonly method: string;
  readonly path: string;
  readonly principalId: string;
  readonly requestId: string;
  readonly statusCode?: number;
  readonly response?: string;
  readonly createdAt: number;
  readonly completedAt?: number;
  readonly ttl: number;
}

export type ClaimResult =
  | { readonly outcome: 'claimed' }
  | { readonly outcome: 'conflict'; readonly existing: IdempotencyRecord };

export type ClaimInput = Omit<
  IdempotencyRecord,
  'status' | 'statusCode' | 'response' | 'completedAt' | 'ttl'
>;

export interface IdempotencyStore {
  claim(r: ClaimInput): Promise<ClaimResult>;
  complete(pk: string, requestId: string, statusCode: number, response: string): Promise<void>;
  release(pk: string, requestId: string): Promise<void>;
  /** Tests and support tooling. */
  get(pk: string): Promise<IdempotencyRecord | undefined>;
}

/**
 * Name check as well as instanceof: if npm ever resolves two copies of
 * `@aws-sdk/client-dynamodb` the instanceof fails, and EVERY key conflict would degrade from
 * a safe 409 into a 503 outage on every retry.
 */
function asConditionalCheckFailure(
  e: unknown,
): { Item?: Record<string, AttributeValue> | undefined } | undefined {
  if (e instanceof ConditionalCheckFailedException) return e;
  const name = (e as { name?: unknown } | null | undefined)?.name;
  return name === 'ConditionalCheckFailedException'
    ? (e as { Item?: Record<string, AttributeValue> | undefined })
    : undefined;
}

/** `status` is a DynamoDB reserved word. */
const NAMES = { '#s': 'status' } as const;

function str(item: Record<string, unknown>, key: string): string {
  const v = item[key];
  // `String(undefined)` would yield the literal "undefined" and let a corrupt item pass as
  // a plausible record.
  if (typeof v !== 'string') throw new Error(`idempotency record is missing ${key}`);
  return v;
}

function toRecord(item: Record<string, unknown>): IdempotencyRecord {
  const status = item.status;
  if (status !== 'completed' && status !== 'processing') {
    // Mapping an unrecognized status to `processing` would wedge the key for 48 h with no
    // diagnostic.
    throw new Error(`idempotency record has an unrecognized status: ${String(status)}`);
  }
  return {
    pk: str(item, 'pk'),
    status,
    bodyHash: str(item, 'bodyHash'),
    method: str(item, 'method'),
    path: str(item, 'path'),
    principalId: str(item, 'principalId'),
    requestId: str(item, 'requestId'),
    createdAt: Number(item.createdAt),
    ttl: Number(item.ttl),
    // exactOptionalPropertyTypes: conditional spread, never an explicit undefined.
    ...(item.statusCode !== undefined ? { statusCode: Number(item.statusCode) } : {}),
    ...(item.response !== undefined ? { response: String(item.response) } : {}),
    ...(item.completedAt !== undefined ? { completedAt: Number(item.completedAt) } : {}),
  };
}

/**
 * Every call reads `dynamoDoc()` and the table name LAZILY. Capturing either at construction
 * or module scope would make `resetConfig`'s client disposal and table re-point (§12.14)
 * silently not take — `useTestDynamoTable` and the store-unavailable suite both depend on it.
 */
export function dynamoIdempotencyStore(): IdempotencyStore {
  const table = (): string => getConfig().idempotency.tableName;

  return {
    async claim(r) {
      try {
        // ONE conditional write: no read-then-write window to lose.
        await dynamoDoc().send(
          new PutCommand({
            TableName: table(),
            Item: {
              pk: r.pk,
              status: 'processing',
              bodyHash: r.bodyHash,
              method: r.method,
              path: r.path,
              principalId: r.principalId,
              requestId: r.requestId,
              createdAt: r.createdAt,
              ttl: r.createdAt + IDEMPOTENCY_TTL_SECONDS,
            },
            ConditionExpression: 'attribute_not_exists(pk)',
            // The existing item arrives IN the exception — no second round trip, and the
            // conflict branch cannot observe a different item than the one that beat it.
            // Requires LocalStack >= 4.0; it silently no-ops on 3.x.
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          }),
        );
        return { outcome: 'claimed' };
      } catch (e) {
        const conflict = asConditionalCheckFailure(e);
        if (conflict === undefined) throw e;
        // Exception payloads are NOT translated by the document client, even though the
        // command was: this is a raw AttributeValue map.
        const item = conflict.Item;
        // No Item means the ReturnValuesOnConditionCheckFailure contract was not honoured —
        // i.e. LocalStack < 4.0, where it silently no-ops and the whole M3 protocol is
        // degraded. Loud, not a mystery 503.
        if (item === undefined) {
          throw new Error(
            'the conditional-check failure carried no Item: ReturnValuesOnConditionCheckFailure is not supported by this endpoint (DynamoDB or LocalStack >= 4.0 required)',
          );
        }
        return { outcome: 'conflict', existing: toRecord(unmarshall(item)) };
      }
    },

    async complete(pk, requestId, statusCode, response) {
      // The requestId guard means a slow, superseded attempt can never overwrite a newer
      // attempt's record.
      await dynamoDoc().send(
        new UpdateCommand({
          TableName: table(),
          Key: { pk },
          UpdateExpression:
            'SET #s = :completed, statusCode = :code, #r = :response, completedAt = :at',
          ConditionExpression: '#s = :processing AND requestId = :rid',
          ExpressionAttributeNames: { ...NAMES, '#r': 'response' },
          ExpressionAttributeValues: {
            ':completed': 'completed',
            ':processing': 'processing',
            ':code': statusCode,
            ':response': response,
            ':at': Math.floor(Date.now() / 1000),
            ':rid': requestId,
          },
        }),
      );
    },

    async release(pk, requestId) {
      await dynamoDoc().send(
        new DeleteCommand({
          TableName: table(),
          Key: { pk },
          ConditionExpression: '#s = :processing AND requestId = :rid',
          ExpressionAttributeNames: NAMES,
          ExpressionAttributeValues: { ':processing': 'processing', ':rid': requestId },
        }),
      );
    },

    async get(pk) {
      const out = await dynamoDoc().send(new GetCommand({ TableName: table(), Key: { pk } }));
      return out.Item === undefined ? undefined : toRecord(out.Item);
    },
  };
}
