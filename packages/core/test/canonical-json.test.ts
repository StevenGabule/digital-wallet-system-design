import { describe, expect, it } from 'vitest';
import { bodyHash, canonicalJson, sha256Hex } from '../src/index.ts';

const shuffle = <T>(xs: readonly T[]): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
};

describe('canonicalJson key ordering', () => {
  it('property: input key order never changes the hash (1000 shuffles)', () => {
    const entries: [string, unknown][] = [
      ['zeta', 1],
      ['alpha', 'two'],
      ['m', { b: [1, 2, { y: true, x: null }], a: 'z' }],
      ['0', 0],
      ['Æ', 'ae'],
      ['nested', { deep: { deeper: [{ k: 1, j: 2 }] } }],
    ];
    const expected = bodyHash(Object.fromEntries(entries));
    for (let i = 0; i < 1000; i++) {
      expect(bodyHash(Object.fromEntries(shuffle(entries)))).toBe(expected);
    }
  });

  it('sorts by UTF-16 code unit, not code point (§12.12)', () => {
    // U+1F600 is the surrogate pair D83D DE00. By UTF-16 code unit D83D < FFFD,
    // so the emoji sorts FIRST; by code point 1F600 > FFFD, it would sort last.
    const out = canonicalJson({ '�': 1, '\u{1F600}': 2 });
    expect(out.indexOf('\u{1F600}')).toBeLessThan(out.indexOf('�'));
    expect(out).toBe(JSON.stringify({ '\u{1F600}': 2, '�': 1 }));
  });

  it('emits no whitespace', () => {
    expect(canonicalJson({ b: 1, a: [1, 2] })).toBe('{"a":[1,2],"b":1}');
  });
});

describe('canonicalJson undefined/null semantics (§12.12)', () => {
  it('drops undefined-valued object properties and keeps null', () => {
    expect(canonicalJson({ a: undefined, b: null, c: 1 })).toBe('{"b":null,"c":1}');
  });

  it('serializes undefined INSIDE an array as null', () => {
    expect(canonicalJson([1, undefined, 3])).toBe('[1,null,3]');
  });

  it('bodyHash(undefined) === bodyHash(null) — absent body is a null body', () => {
    expect(bodyHash(undefined)).toBe(bodyHash(null));
  });

  it('an empty object and an all-undefined object hash the same', () => {
    expect(bodyHash({})).toBe(bodyHash({ a: undefined }));
  });
});

describe('canonicalJson value handling', () => {
  it('honors toJSON BEFORE key sorting (a Date becomes its ISO string)', () => {
    const d = new Date('2026-07-29T12:00:00.000Z');
    expect(canonicalJson({ at: d })).toBe('{"at":"2026-07-29T12:00:00.000Z"}');
  });

  it('honors toJSON on nested custom objects', () => {
    const custom = { toJSON: () => ({ z: 1, a: 2 }) };
    expect(canonicalJson({ v: custom })).toBe('{"v":{"a":2,"z":1}}');
  });

  it('normalizes -0 to 0', () => {
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson({ a: -0 })).toBe('{"a":0}');
    expect(bodyHash({ a: -0 })).toBe(bodyHash({ a: 0 }));
  });

  it.each([NaN, Infinity, -Infinity])('throws on the non-finite number %p', (n) => {
    expect(() => canonicalJson({ a: n })).toThrow();
  });

  it.each([
    ['BigInt', 1n],
    ['Map', new Map([['a', 1]])],
    ['Set', new Set([1])],
    ['function', () => 1],
    ['symbol', Symbol('s')],
  ])('throws on %s', (_label, v) => {
    expect(() => canonicalJson({ a: v })).toThrow();
    expect(() => canonicalJson(v)).toThrow();
  });

  it('throws on a circular structure instead of blowing the stack', () => {
    const o: Record<string, unknown> = { a: 1 };
    o.self = o;
    expect(() => canonicalJson(o)).toThrow(/circular/);
    const arr: unknown[] = [1];
    arr.push(arr);
    expect(() => canonicalJson(arr)).toThrow(/circular/);
  });

  it('allows a repeated (non-circular) reference', () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it('throws past the depth ceiling rather than overflowing the stack', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 5_000; i++) deep = [deep];
    expect(() => canonicalJson(deep)).toThrow(/deeper than/);
  });

  it('rejects exotic objects that would otherwise collide with a plain object', () => {
    // This digest is the idempotency replay key — a Uint8Array must not hash equal to
    // {0:1,1:2}, nor a class instance to the plain object of its fields.
    class Wallet {
      id = 'wal_1';
    }
    expect(() => canonicalJson(new Uint8Array([1, 2]))).toThrow();
    expect(() => canonicalJson(new Wallet())).toThrow();
    expect(() => canonicalJson(new String('ab'))).toThrow();
    expect(() => canonicalJson(new Number(1))).toThrow();
    expect(() => canonicalJson(/x/)).toThrow();
    expect(() => canonicalJson(new WeakMap())).toThrow();
    expect(() => canonicalJson(new Error('x'))).toThrow();
  });

  it('accepts a null-prototype object (JSON.parse of a plain body)', () => {
    const o = Object.create(null) as Record<string, unknown>;
    o.b = 1;
    o.a = 2;
    expect(canonicalJson(o)).toBe('{"a":2,"b":1}');
  });

  it('ignores inherited keys', () => {
    const proto = { inherited: 'nope' };
    const o = Object.create(proto) as Record<string, unknown>;
    // Object.create gives a non-Object.prototype proto, so this must be rejected outright
    // rather than silently dropping the inherited key.
    expect(() => canonicalJson(o)).toThrow();
  });

  it('drops a property whose toJSON returns undefined', () => {
    const v = { toJSON: () => undefined };
    expect(canonicalJson({ a: v, b: 1 })).toBe('{"b":1}');
    expect(canonicalJson([v])).toBe('[null]');
  });

  it('passes the property key to toJSON, exactly as JSON.stringify does', () => {
    const seen: string[] = [];
    const probe = {
      toJSON(key: string) {
        seen.push(key);
        return 1;
      },
    };
    canonicalJson({ outer: probe });
    JSON.stringify({ outer: probe });
    expect(seen).toEqual(['outer', 'outer']);
  });

  it('property: nested key order never changes the hash', () => {
    const build = (order: string[]): Record<string, unknown> =>
      Object.fromEntries(order.map((k) => [k, { [`${k}v`]: [1, { z: k, a: k }] }]));
    const keys = ['q', 'b', 'zz', 'a', 'm'];
    const expected = bodyHash(build(keys));
    for (let i = 0; i < 200; i++) expect(bodyHash(build(shuffle(keys)))).toBe(expected);
  });

  it('handles scalars and arrays at the top level', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(1)).toBe('1');
    expect(canonicalJson('s')).toBe('"s"');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson([])).toBe('[]');
  });
});

describe('sha256Hex', () => {
  it('is the standard sha256 hex digest', () => {
    expect(sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('accepts bytes as well as strings', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(sha256Hex('abc'));
  });

  it('bodyHash === sha256Hex(canonicalJson(body))', () => {
    const body = { b: 1, a: 2 };
    expect(bodyHash(body)).toBe(sha256Hex(canonicalJson(body)));
  });
});
