// ASUN text grammar v1.7 semantic rules (conformance/GRAMMAR.abnf S4, S11–S13)
// and the matching canonical encoder rules (CANONICAL.md C7, C9).
import { describe, expect, it } from 'vitest';
import { AsunError, decode, encode, encodePretty, encodePrettyTyped, encodeTyped } from '../src/index.js';

const rejects = (text: string, msg: RegExp) => expect(() => decode(text), text).toThrow(msg);
const encoders = [encode, encodeTyped, encodePretty, encodePrettyTyped];

describe('decode: S12 column types', () => {
  it('accepts columns whose non-null values have one kind', () => {
    expect(decode('[{zip}]:(90210),(12345)')).toEqual([{ zip: 90210 }, { zip: 12345 }]);
    expect(decode('[{zip}]:("90210"),(007)')).toEqual([{ zip: '90210' }, { zip: '007' }]);
    expect(decode('[{zip@str}]:(90210),(007)')).toEqual([{ zip: '90210' }, { zip: '007' }]);
    // integers and floats are one kind; each value keeps its own type
    expect(decode('[{s}]:(87),(95.5),(18446744073709551615)')).toEqual([{ s: 87 }, { s: 95.5 }, { s: 18446744073709551615n }]);
    expect(decode('[{v}]:(_),(x),(_),(y)')).toEqual([{ v: null }, { v: 'x' }, { v: null }, { v: 'y' }]);
    expect(decode('[{b}]:("true"),(x)')).toEqual([{ b: 'true' }, { b: 'x' }]);
    expect(decode('[{b}]:(true),(false),(_)')).toEqual([{ b: true }, { b: false }, { b: null }]);
    // array elements and map values are not columns
    expect(decode('[{t}]:([1,a]),([b,true])')).toEqual([{ t: [1, 'a'] }, { t: ['b', true] }]);
    expect(decode('{m@[:]}:([a:1,b:x,c:true])')).toEqual({ m: new Map<unknown, unknown>([['a', 1], ['b', 'x'], ['c', true]]) });
    // each declaration is its own column
    expect(decode('{a@{v},b@{v}}:((1),(x))')).toEqual({ a: { v: 1 }, b: { v: 'x' } });
    expect(decode('{a@[{v}]}:([(1),(2.5),(_)])')).toEqual({ a: [{ v: 1 }, { v: 2.5 }, { v: null }] });
    expect(decode('{m@[str:{v}]}:([a:(1),b:(2)])')).toEqual({ m: new Map([['a', { v: 1 }], ['b', { v: 2 }]]) });
    expect(decode('[{p@{v}}]:((x)),((y))')).toEqual([{ p: { v: 'x' } }, { p: { v: 'y' } }]);
  });

  it('rejects a column that changes kind, at any depth', () => {
    const mixed = /column "(zip|v)" changes kind/;
    for (const t of [
      '[{zip}]:(90210),(007)',
      '[{zip}]:(007),(90210)',
      '[{zip}]:(90210),("90210")',
      '[{v}]:(true),(1)',
      '[{v}]:(x),(true)',
      '[{v}]:(x),([1])',
      '[{v}]:([1]),(2)',
      '[{v}]:(_),(1),(x)',
      '{a@[{v}]}:([(1),(x)])',
      '{m@[str:{v}]}:([a:(1),b:(x)])',
      '{m@[:{v}]}:([1:(1),2:(x)])',
      '[{p@{v}}]:((1)),((x))',
      '[{p@{q@{v}}}]:(((1))),(((x)))',
      '[{a@[{v}]}]:([(1)]),([(x)])',
      '[{a@[[{v}]]}]:([[(1)]]),([[(x)]])',
      '{id,a@[{v}]}:(1,[(true),(x)])',
      '{a@[{w,v}]}:([(1,_),(1,2),(1,[])])',
    ])
      rejects(t, mixed);
    expect(() => decode('[{zip}]:(1),(x)')).toThrow('column "zip" changes kind: number, then string');
  });

  it('keeps column state per decode call', () => {
    // The schema text is cached across calls; the column kinds are not.
    expect(decode('[{zip,n}]:(1,a),(2,b)')).toEqual([{ zip: 1, n: 'a' }, { zip: 2, n: 'b' }]);
    expect(decode('[{zip,n}]:(x,1),(y,2)')).toEqual([{ zip: 'x', n: 1 }, { zip: 'y', n: 2 }]);
    expect(decode('{zip,n}:(1,a)')).toEqual({ zip: 1, n: 'a' });
    expect(decode('{zip,n}:(x,[1])')).toEqual({ zip: 'x', n: [1] });
    rejects('[{zip,n}]:(1,a),(x,b)', /column "zip"/);
  });
});

describe('decode: S13 tuples need a schema', () => {
  it('rejects tuples that no schema gives fields', () => {
    for (const t of ['[(1,a),(2,b)]', '{t}:((1,a))', '{t@[]}:([(1)])', '{m@[str:]}:([a:(1)])', '{m@[:]}:([a:()])', '[[(1)]]', '[{t}]:((1))', '(1)'])
      rejects(t, /tuple needs a schema/);
  });

  it('accepts tuples under a schema', () => {
    expect(decode('{t@{x,y}}:((1,a))')).toEqual({ t: { x: 1, y: 'a' } });
    expect(decode('{t@[{x}]}:([(1),_])')).toEqual({ t: [{ x: 1 }, null] });
    expect(decode('{m@[str:{x}]}:([a:(1)])')).toEqual({ m: new Map([['a', { x: 1 }]]) });
    expect(decode('{t@{}}:(())')).toEqual({ t: {} });
    // parentheses inside quoted strings are content
    expect(decode('[{t}]:("(1)"),("(2)")')).toEqual([{ t: '(1)' }, { t: '(2)' }]);
  });
});

describe('decode: S11 map key types', () => {
  it('rejects maps whose keys mix integers and strings when the key type is omitted', () => {
    for (const t of ['{m@[:]}:([1:x,"1":y])', '{m@[:]}:([a:1,b:x,1:true])', '{m@[:]}:([1:x,a:y])', '{m@[:int]}:([a:1,2:3])', '{m@[:]}:([-1:x,007:y])'])
      rejects(t, /all keys of a map have one type/);
  });

  it('accepts one key type per map', () => {
    expect(decode('{m@[:]}:([1:x,-2:y])')).toEqual({ m: new Map<unknown, unknown>([[1, 'x'], [-2, 'y']]) });
    expect(decode('{m@[:]}:([a:1,"1":2])')).toEqual({ m: new Map<unknown, unknown>([['a', 1], ['1', 2]]) });
    expect(decode('{m@[str:]}:([a:x,1:y])')).toEqual({ m: new Map([['a', 'x'], ['1', 'y']]) });
    expect(decode('{m@[int:]}:([1:x,-2:y])')).toEqual({ m: new Map([[1, 'x'], [-2, 'y']]) });
    // maps of one column may differ from each other
    expect(decode('[{m@[:]}]:([a:1]),([1:2])')).toEqual([
      { m: new Map<unknown, unknown>([['a', 1]]) },
      { m: new Map<unknown, unknown>([[1, 2]]) },
    ]);
  });
});

describe('decode: S4 integer range', () => {
  it('reads every integer in [-2^63, 2^64-1] exactly', () => {
    expect(decode('[18446744073709551615,-9223372036854775808,9007199254740991,9007199254740993]')).toEqual([
      18446744073709551615n,
      -9223372036854775808n,
      9007199254740991,
      9007199254740993n,
    ]);
    expect(decode('{a@int}:(18446744073709551615)')).toEqual({ a: 18446744073709551615n });
    expect(decode('{m@[int:str]}:([-9223372036854775808:x])')).toEqual({ m: new Map([[-9223372036854775808n, 'x']]) });
  });

  it('rejects integers outside that range', () => {
    for (const t of ['18446744073709551616', '[-9223372036854775809]', '{a}:(99999999999999999999999)', '{a@int}:(18446744073709551616)', '{m@[:]}:([18446744073709551616:x])', '{m@[int:]}:([-9223372036854775809:x])', '[1' + '0'.repeat(400) + ']'])
      rejects(t, /outside the range/);
  });

  it('reads an integer literal under @float as a float', () => {
    expect(decode('{a@float}:(18446744073709551616)')).toEqual({ a: 18446744073709551616 });
    expect(decode('{a@float}:(-' + '9'.repeat(30) + ')')).toEqual({ a: -1e30 });
  });
});

describe('encode: C7 mixed-column', () => {
  it('rejects an object field whose values change kind', () => {
    const bad: unknown[] = [
      [{ zip: 90210 }, { zip: '007' }],
      [{ v: 1 }, { v: [1] }],
      [{ v: [1] }, { v: 1 }],
      [{ v: true }, { v: 1 }],
      [{ v: 'x' }, { v: false }],
      [{ v: 1n }, { v: 'x' }],
      [{ v: { x: 1 } }, { v: 1 }],
      [{ v: new Map() }, { v: [] }],
      [{ v: null }, { v: 1 }, { v: 'x' }],
      { a: [{ v: 1 }, { v: 'x' }] },
      { m: new Map([['a', { v: 1 }], ['b', { v: 'x' }]]) },
      [{ p: { v: 1 } }, { p: { v: 'x' } }],
      [{ a: [{ v: 1 }] }, { a: [{ v: 'x' }] }],
      // values seen on the two-pass path (a field added after a tuple was written)
      [{ a: 1 }, { a: 2, b: 'x' }, { a: 'y' }],
    ];
    for (const v of bad) for (const f of encoders) expect(() => f(v), f.name).toThrow(/mixed-column/);
    expect(() => encode([{ zip: 1 }, { zip: 'x' }])).toThrow('column "zip" changes kind: number, then string');
  });

  it('accepts one kind per column; array elements and map values may mix', () => {
    expect(encodeTyped([{ v: 1 }, { v: 2.5 }])).toBe('[{v@float}]:(1),(2.5)');
    expect(encode([{ v: 1 }, { v: 2n ** 64n - 1n }, { v: null }])).toBe('[{v}]:(1),(18446744073709551615),(_)');
    expect(encodeTyped({ v: [1, 'a', true, null] })).toBe('{v@[]}:([1,a,true,_])');
    expect(encode([1, 'a', true])).toBe('[1,a,true]');
    expect(encode({ v: [1, [2]] })).toBe('{v@[]}:([1,[2]])');
    expect(encodeTyped({ m: new Map<unknown, unknown>([['a', 1], ['b', 'x']]) })).toBe('{m@[str:]}:([a:1,b:x])');
    expect(encodeTyped([{ v: [1] }, { v: ['x'] }])).toBe('[{v@[]}]:([1]),([x])');
    expect(encode({ a: { v: 1 }, b: { v: 'x' } })).toBe('{a@{v},b@{v}}:((1),(x))');
    for (const v of [[{ v: 1 }, { v: 2.5 }], { a: [{ v: 1 }, { v: null }, { v: 2 }] }, [{ t: [1, 'a'] }, { t: ['b', true] }]])
      for (const f of encoders) expect(decode(f(v))).toEqual(v);
  });
});

describe('encode: C9 mixed-keys', () => {
  it('rejects a map whose keys mix integers and strings', () => {
    for (const m of [
      new Map<unknown, unknown>([['b', 1], [10, 2]]),
      new Map<unknown, unknown>([[1n, 'a'], ['1', 'b']]),
      new Map<unknown, unknown>([['a', 1], ['b', 2], [3, 3]]),
    ]) {
      for (const f of encoders) {
        expect(() => f({ m }), f.name).toThrow(/mixed-keys/);
        expect(() => f([{ m: new Map() }, { m }]), f.name).toThrow(/mixed-keys/);
      }
    }
  });

  it('lets maps at one position differ in key type', () => {
    const rows = [{ m: new Map<unknown, unknown>([['a', 1]]) }, { m: new Map<unknown, unknown>([[1, 2]]) }];
    expect(encode(rows)).toBe('[{m@[:]}]:([a:1]),([1:2])');
    expect(encodeTyped(rows)).toBe('[{m@[:int]}]:([a:1]),([1:2])');
    expect(decode(encodeTyped(rows))).toEqual(rows);
  });
});

describe('errors are AsunError', () => {
  it('uses AsunError for every 1.7 rule', () => {
    for (const t of ['[{v}]:(1),(x)', '[(1)]', '{m@[:]}:([1:x,a:y])', '[18446744073709551616]']) expect(() => decode(t)).toThrow(AsunError);
    expect(() => encode([{ v: 1 }, { v: 'x' }])).toThrow(AsunError);
    expect(() => encode({ m: new Map<unknown, unknown>([[1, 'x'], ['a', 'y']]) })).toThrow(AsunError);
  });
});
