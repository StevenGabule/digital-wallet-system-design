import { createHash } from 'node:crypto';
import { ValidationError } from './errors.ts';

/**
 * Two splits computing `bodyHash` differently silently breaks idempotency replay, so every
 * rule here is normative (spec §4.1 + §12.12). Each one has a named test case.
 */
/**
 * Bodies reach this from the wire, so recursion is bounded twice: a cycle guard (a plain
 * object can reference itself) and a depth ceiling (a few thousand nested arrays fit inside
 * any body limit and would otherwise blow the stack as a RangeError — which is not an
 * AppError and would escape every `instanceof` handler downstream).
 */
export const MAX_CANONICAL_DEPTH = 64;

function serialize(v: unknown, seen: Set<object>, depth: number, key: string): string | undefined {
  if (v === null) return 'null';

  switch (typeof v) {
    case 'undefined':
      // Signals "drop me" to the object branch; arrays turn it into null.
      return undefined;
    case 'boolean':
    case 'string':
      return JSON.stringify(v);
    case 'number': {
      if (!Number.isFinite(v)) throw new ValidationError('cannot canonicalize a non-finite number');
      return JSON.stringify(Object.is(v, -0) ? 0 : v);
    }
    case 'bigint':
    case 'symbol':
    case 'function':
      throw new ValidationError(`cannot canonicalize a ${typeof v}`);
    default:
      break;
  }

  const o = v as object;

  if (depth > MAX_CANONICAL_DEPTH) {
    throw new ValidationError(`cannot canonicalize deeper than ${MAX_CANONICAL_DEPTH} levels`);
  }
  if (seen.has(o)) throw new ValidationError('cannot canonicalize a circular structure');
  seen.add(o);
  try {
    // toJSON is honored BEFORE key sorting, so a Date becomes its ISO string and is then
    // treated as the string it now is. It receives the property key, exactly as
    // JSON.stringify passes it — a toJSON that branches on the key must not diverge here.
    const toJSON = (o as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
      return serialize((toJSON as (this: object, k: string) => unknown).call(o, key), seen, depth, key);
    }

    if (Array.isArray(o)) {
      // Order is preserved; `undefined` inside an array is `null` (JSON semantics).
      return `[${o
        .map((e, i) => serialize(e, seen, depth + 1, String(i)) ?? 'null')
        .join(',')}]`;
    }

    // Allowlist, not denylist. Anything exotic that survives to the key-walk would be
    // serialized as its own enumerable keys, and this digest IS the idempotency replay key:
    // a Uint8Array([1,2]) must not collide with {0:1,1:2}, nor a class instance with the
    // plain object of its fields. §12.12 makes Map/Set throw for exactly this reason; the
    // same reasoning covers every other exotic object.
    const proto = Object.getPrototypeOf(o) as object | null;
    if (proto !== Object.prototype && proto !== null) {
      throw new ValidationError(
        `cannot canonicalize a ${o.constructor?.name ?? 'non-plain object'}`,
      );
    }

    // Default `.sort()` compares by UTF-16 code unit, which is exactly what §12.12 requires
    // — and is NOT code-point order for non-BMP keys.
    const keys = Object.keys(o).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const s = serialize((o as Record<string, unknown>)[k], seen, depth + 1, k);
      if (s !== undefined) parts.push(`${JSON.stringify(k)}:${s}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(o);
  }
}

export function canonicalJson(v: unknown): string {
  return serialize(v, new Set(), 0, '') ?? 'null';
}

export function sha256Hex(v: string | Uint8Array): string {
  return createHash('sha256').update(v).digest('hex');
}

/** An absent body is a null body: bodyHash(undefined) === bodyHash(null). */
export function bodyHash(body: unknown): string {
  return sha256Hex(canonicalJson(body));
}
