import { newId } from '@app/core';
import { idempotent } from '../src/index.ts';

export const key = (): string => `idem_${newId('req')}`;

export interface PostOptions {
  url: string;
  path?: string;
  key?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function post(o: PostOptions): Promise<{
  status: number;
  headers: Headers;
  text: string;
  json: () => unknown;
}> {
  const res = await fetch(`${o.url}${o.path ?? '/pay'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(o.key !== undefined ? { 'idempotency-key': o.key } : {}),
      ...o.headers,
    },
    body: JSON.stringify(o.body ?? { amountMinor: 100 }),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text) as unknown,
  };
}

export { idempotent };
