// ASUN text grammar v1.6 (conformance/GRAMMAR.abnf, rules S1–S11).
import { describe, expect, it } from 'vitest';
import {
  AsunError,
  decode,
  encode,
  encodePretty,
  encodePrettyTyped,
  encodeTyped,
} from '../src/index.js';

const rejects = (text: string) => expect(() => decode(text), text).toThrow(AsunError);

describe('decode: null and blank positions', () => {
  it('_ is the only null; null is a plain string', () => {
    expect(decode('_')).toBe(null);
    expect(decode('null')).toBe('null');
    expect(decode('"_"')).toBe('_');
    expect(decode('{a,b@str}:(_,null)')).toEqual({ a: null, b: 'null' });
    expect(decode('{a@int,b@{x},c@[int],d@[str:int]}:(_,_,_,_)')).toEqual({ a: null, b: null, c: null, d: null });
    expect(decode('[_,1]')).toEqual([null, 1]);
    expect(decode('_x')).toBe('_x');
  });

  it('rejects blank slots and trailing commas', () => {
    for (const t of ['{a,b}:(1,)', '{a,b}:(,1)', '{a,b}:(,)', '[1,,3]', '[,1]', '[1,2,]', '[,]', '{a,b,}:(1,2)', '[{a}]:(1),', '[{a}]:(1),,(2)'])
      rejects(t);
  });

  it('enforces element counts (S1)', () => {
    rejects('{a@int}:()');
    rejects('{a,b}:(1)');
    rejects('{a,b}:(1,2,3)');
    expect(decode('{}:()')).toEqual({});
    expect(decode('{a}:(_)')).toEqual({ a: null });
  });
});

describe('decode: scalars', () => {
  it('resolves unquoted tokens by S2 with JSON numbers', () => {
    expect(decode('[007,-0,1e3,01.5,123abc,- 5,TRUE,true]')).toEqual(['007', 0, 1000, '01.5', '123abc', '- 5', 'TRUE', true]);
    expect(decode('9223372036854775807')).toBe(9223372036854775807n);
    expect(decode('12:30')).toBe('12:30');
    expect(decode('﻿hello')).toBe('hello');
  });

  it('treats scalar hints as authoritative (S3)', () => {
    expect(decode('{a@str,b@str,c@str}:(42,true,007)')).toEqual({ a: '42', b: 'true', c: '007' });
    expect(decode('{a@float}:(3)')).toEqual({ a: 3 });
    for (const t of ['{a@int}:(1.5)', '{a@int}:(1e3)', '{a@int}:(007)', '{a@int}:("1")', '{a@int}:(4 2)', '{a@bool}:(True)', '{a@bool}:("true")', '{a@float}:(01.5)', '{a@str}:((1))', '{a@{x}}:(1)', '{a@[int]}:(1)'])
      rejects(t);
  });

  it('rejects float overflow (S4)', () => {
    rejects('1e309');
    rejects('{a@float}:(-1e400)');
    expect(decode('1e-400')).toBe(0);
  });
});

describe('decode: strings', () => {
  it('accepts exactly the JSON escapes (S5)', () => {
    expect(decode('"a\\"b\\\\c\\/d\\b\\f\\n\\r\\t\\u00e9"')).toBe('a"b\\c/d\b\f\n\r\té');
    expect(decode('"\\ud83d\\ude00"')).toBe('😀');
    for (const t of ['"a\\,b"', '"\\x"', '"\\:"', '"\\ud83d"', '"\\ude00x"', '"\\u12"', '"a\nb"', '"a\tb"', '"open'])
      rejects(t);
  });

  it('plain strings have no escapes and stop at structural characters', () => {
    for (const t of ['a\\b', '{a}:(a\\,b)', '{a}:(a\nb)', '{a}:(x"y")', '{a}:(x{y)', 'a,b']) rejects(t);
    expect(decode('{a}:(  Alice Smith  )')).toEqual({ a: 'Alice Smith' });
    expect(decode('[a/b*c,https://a.com/x?y=1,a@b]')).toEqual(['a/b*c', 'https://a.com/x?y=1', 'a@b']);
  });

  it('rejects lone surrogates in the source text', () => {
    rejects('"a\ud800"');
    rejects('a\udc00');
  });
});

describe('decode: comments and layout', () => {
  it('treats comments as layout between tokens', () => {
    expect(decode('{id@int /* pk */, name@str}:(1,Alice)')).toEqual({ id: 1, name: 'Alice' });
    expect(decode('{a,b}:(x /* c */,y/*d*/)')).toEqual({ a: 'x', b: 'y' });
    expect(decode('[/* first */ 1, 2 /* last */]')).toEqual([1, 2]);
    expect(decode('[ {id@int} ] : (1) , (2)')).toEqual([{ id: 1 }, { id: 2 }]);
    expect(decode('{ a /*x*/ @ /*y*/ [ /*z*/ str : int ] }:([a/**/:/**/1])')).toEqual({ a: new Map([['a', 1]]) });
  });

  it('rejects comments that split tokens, nest or never end', () => {
    rejects('{a}:(x/*c*/y)');
    rejects('/* /* */ */{a}:(1)');
    rejects('/* nope {a}:(1)');
    rejects('  /* only a comment */ ');
  });
});

describe('decode: schema', () => {
  it('rejects duplicate field names after unescaping (S6)', () => {
    rejects('{a,a}:(1,2)');
    rejects('{a,"a"}:(1,2)');
    expect(decode('{"a b","\\u0061"}:(1,2)')).toEqual({ 'a b': 1, a: 2 });
  });

  it('accepts only the v1.6 binding syntax', () => {
    for (const t of ['{a@str?}:(x)', '{a@INT}:(1)', '{a@auto}:(1)', '{a-b}:(1)', '{a b}:(1)', '{a@[float:int]}:([])', '{a@[{x}:int]}:([])', '{a@<int>}:(1)'])
      rejects(t);
    expect(decode('{tags@[],m@[[int]]}:([a,1],[[1],[]])')).toEqual({ tags: ['a', 1], m: [[1], []] });
  });

  it('decodes zero rows as an empty array (S9) and rejects top-level tuples', () => {
    expect(decode('[{a,b}]:')).toEqual([]);
    rejects('(1,2)');
    rejects('()');
    rejects('');
  });

  it('rejects tuples without a schema (1.7 S13)', () => {
    rejects('{v,kids@[]}:(1,[(2,[]),(3,[])])');
    expect(decode('{v,kids@[{v,kids@[]}]}:(1,[(2,[]),(3,[])])')).toEqual({ v: 1, kids: [{ v: 2, kids: [] }, { v: 3, kids: [] }] });
  });
});

describe('decode: maps (S11)', () => {
  it('decodes maps as Map under a map binding', () => {
    expect(decode('{user@str,attrs@[str:int]}:(Alice,[age:30,score:95])')).toEqual({
      user: 'Alice',
      attrs: new Map([['age', 30], ['score', 95]]),
    });
    expect(decode('{m@[str:int]}:([])')).toEqual({ m: new Map() });
    expect(decode('{m@[int:str]}:([1:one,-2:minus two])')).toEqual({ m: new Map([[1, 'one'], [-2, 'minus two']]) });
    expect(decode('{m@[str:str]}:([start:12:30,"a:b":x])')).toEqual({ m: new Map([['start', '12:30'], ['a:b', 'x']]) });
    expect(decode('{m@[str:int]}:([1:10,007:20])')).toEqual({ m: new Map([['1', 10], ['007', 20]]) });
    expect(decode('{m@[:]}:([a:1,"1":y])')).toEqual({ m: new Map<unknown, unknown>([['a', 1], ['1', 'y']]) });
    expect(decode('{m@[:]}:([1:x,-2:y])')).toEqual({ m: new Map<unknown, unknown>([[1, 'x'], [-2, 'y']]) });
    expect(decode('{m@[str:{x@int}]}:([a:(1),b:_])')).toEqual({ m: new Map([['a', { x: 1 }], ['b', null]]) });
    expect(decode('[{id@int,tags@[str:str]}]:(1,[env:prod]),(2,[])')).toEqual([
      { id: 1, tags: new Map([['env', 'prod']]) },
      { id: 2, tags: new Map() },
    ]);
  });

  it('is an array everywhere else', () => {
    expect(decode('[a:1,12:30]')).toEqual(['a:1', '12:30']);
    expect(decode('{m@[]}:([a:1])')).toEqual({ m: ['a:1'] });
    rejects('[a:(1)]');
  });

  it('rejects bad keys, duplicates and blank entries', () => {
    for (const t of ['{m@[str:int]}:([a:1,a:2])', '{m@[str:int]}:([1:1,"1":2])', '{m@[str:int]}:([_:1])', '{m@[:]}:([true:1])', '{m@[:]}:([1.5:1])', '{m@[int:str]}:([a:x])', '{m@[int:str]}:(["1":x])', '{m@[str:int]}:([a:x])', '{m@[str:int]}:([1,2])', '{m@[str:int]}:([a:1,])', '{m@[str:int]}:([a:])', '{m@[str:int]}:([:1])'])
      rejects(t);
  });
});

describe('encode (v1.6)', () => {
  it('writes null as _ and never emits the null keyword', () => {
    expect(encode(null)).toBe('_');
    expect(encode(undefined as never)).toBe('_');
    expect(encode({ a: null, b: undefined, c: 'null' })).toBe('{a,b,c}:(_,_,null)');
    expect(encode([1, null])).toBe('[1,_]');
  });

  it('quotes exactly what S7 and the plain-string grammar require', () => {
    const strs = ['_', 'true', 'false', '42', '-0.5e3', '', ' x', 'x ', 'a,b', '(x)', 'a/*b', 'a"b', 'a\\b', 'tab\t', '﻿bom'];
    for (const s of strs) expect(encode(s).startsWith('"'), s).toBe(true);
    const plain = ['007', 'null', 'a@b.com', '12:30', 'a/b*c', '*/', 'Alice Smith', '123abc', '- 5', 'TRUE', '中文 ✓'];
    for (const s of plain) expect(encode(s), s).toBe(s);
    for (const s of [...strs, ...plain]) expect(decode(encode({ s }))).toEqual({ s });
  });

  it('infers one schema that fits every row (S8)', () => {
    const rows = [{ id: 1, addr: null }, { id: 2, addr: { city: 'NYC', zip: 10001 } }];
    expect(encode(rows)).toBe('[{id,addr@{city,zip}}]:(1,_),(2,(NYC,10001))');
    expect(encodeTyped(rows)).toBe('[{id@int,addr@{city@str,zip@int}}]:(1,_),(2,(NYC,10001))');
    expect(decode(encode(rows))).toEqual(rows);
    // keys missing from a row are written as _ (and decode as null)
    expect(encode([{ a: 1 }, { b: 'x' }])).toBe('[{a,b}]:(1,_),(_,x)');
  });

  it('emits scalar hints only for uniform fields in typed mode', () => {
    const rows = [{ i: 1, f: 1, s: 'x', b: true, m: [1], n: null }, { i: 2, f: 2.5, s: '2', b: false, m: ['x'], n: null }];
    expect(encodeTyped(rows)).toBe('[{i@int,f@float,s@str,b@bool,m@[],n}]:(1,1,x,true,[1],_),(2,2.5,"2",false,[x],_)');
    expect(decode(encodeTyped(rows))).toEqual(rows);
    expect(encodeTyped({ v: [1, 'two', null] })).toBe('{v@[]}:([1,two,_])');
  });

  it('encodes Map values with a map binding', () => {
    const obj = { attrs: new Map([['age', 30], ['k:1', 2]]), ids: new Map([[1, 'one'], [-2, 'two']]), e: new Map() };
    expect(encode(obj)).toBe('{attrs@[:],ids@[:],e@[:]}:([age:30,"k:1":2],[-2:two,1:one],[])');
    expect(encodeTyped(obj)).toBe('{attrs@[str:int],ids@[int:str],e@[:]}:([age:30,"k:1":2],[-2:two,1:one],[])');
    expect(decode(encode(obj))).toEqual(obj);
    expect(decode(encodeTyped(obj))).toEqual(obj);
    const strs = { m: new Map<unknown, unknown>([['1', 'a'], ['_', 'c']]) };
    expect(encode(strs)).toBe('{m@[:]}:(["1":a,"_":c])');
    expect(decode(encode(strs))).toEqual(strs);
  });

  it('rejects values ASUN cannot represent', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const bad: unknown[] = [
      NaN,
      { a: Infinity },
      new Map([['a', 1]]),
      [{ a: { x: 1 } }, { a: 's' }],
      [{ a: 1 }, null],
      { m: new Map([[1.5, 'x']]) },
      { s: 'a\ud800' },
      cyclic,
    ];
    for (const v of bad) expect(() => encode(v)).toThrow(AsunError);
  });

  it('pretty output stays decodable with maps and long values', () => {
    const rows = Array.from({ length: 2 }, (_, i) => ({
      id: i,
      text: 'x'.repeat(80),
      m: new Map([['k', 'v'.repeat(90)], ['n:2', 'w']]),
      list: Array.from({ length: 30 }, (_, j) => `item${j}`),
    }));
    expect(decode(encodePretty(rows))).toEqual(rows);
    expect(decode(encodePrettyTyped(rows))).toEqual(rows);
    expect(encodePretty('a:b')).toBe('a:b');
  });

  it('encodes scalars and plain arrays in typed mode too', () => {
    expect(encodeTyped(42)).toBe('42');
    expect(encodeTyped('_')).toBe('"_"');
    expect(encodeTyped([])).toBe('[]');
    expect(encodeTyped([[1, 2], ['x']])).toBe('[[1,2],[x]]');
  });
});

describe('schema caches', () => {
  it('encode header cache follows names, kinds and mode', () => {
    expect(encodeTyped({ a: 1, b: 'x' })).toBe('{a@int,b@str}:(1,x)');
    expect(encode({ a: 1, b: 'x' })).toBe('{a,b}:(1,x)');
    expect(encodeTyped({ a: 1, b: 'x' })).toBe('{a@int,b@str}:(1,x)');
    expect(encodeTyped({ a: 'y', b: 'x' })).toBe('{a@str,b@str}:(y,x)');
    expect(encodeTyped({ b: 'x', a: 1 })).toBe('{b@str,a@int}:(x,1)');
    expect(encodeTyped({ a: 1, b: { c: 2 } })).toBe('{a@int,b@{c@int}}:(1,(2))');
    expect(encodeTyped({ a: 1, b: null })).toBe('{a@int,b}:(1,_)');
  });

  it('decode header cache reuses only identical schemas', () => {
    expect(decode('{a@int,b}:(1,2)')).toEqual({ a: 1, b: 2 });
    expect(decode('{a@int,b}:(3,x)')).toEqual({ a: 3, b: 'x' });
    expect(decode('{a@str,b}:(3,x)')).toEqual({ a: '3', b: 'x' });
    expect(() => decode('{a@int,b}:(x,1)')).toThrow(AsunError);
    expect(decode('[{a@int,b}]:(1,2),(3,4)')).toEqual([{ a: 1, b: 2 }, { a: 3, b: 4 }]);
    expect(decode('{a@int,b}/*c*/:(5,6)')).toEqual({ a: 5, b: 6 });
    expect(() => decode('{a@int,b,b}:(1,2,3)')).toThrow(AsunError);
  });
});

// conformance/canonical/CANONICAL.md: the single text form every encoder writes.
describe('canonical encoding', () => {
  it('C1: compact output has no whitespace and no trailing newline', () => {
    expect(encode([{ a: 1, b: 'x y' }, { a: 2, b: null }])).toBe('[{a,b}]:(1,x y),(2,_)');
    expect(encodeTyped({ a: [1, 2], m: new Map([['k', 1]]) })).toBe('{a@[int],m@[str:int]}:([1,2],[k:1])');
  });

  it('C3: JS numbers are integers when safe, floats otherwise', () => {
    const cases: [number, string][] = [
      [0, '0'], [-5, '-5'], [2, '2'], [2 ** 53 - 1, '9007199254740991'],
      [-0, '-0.0'], [0.1, '0.1'], [-0.25, '-0.25'], [123456789.125, '123456789.125'],
      [2 ** 53, '9007199254740992.0'], [1e16, '1e16'], [1.2345e17, '1.2345e17'], [1e21, '1e21'],
      [1.5e300, '1.5e300'], [1.7976931348623157e308, '1.7976931348623157e308'],
      [1e-5, '0.00001'], [1e-6, '1e-6'], [-1.5e-6, '-1.5e-6'], [1e-7, '1e-7'], [5e-324, '5e-324'],
    ];
    for (const [x, text] of cases) {
      expect(encode(x), String(x)).toBe(text);
      expect(Object.is(decode(encode({ x })).x, x), String(x)).toBe(true);
    }
    expect(encode(12345678901234567890n)).toBe('12345678901234567890');
  });

  it('C6: names matching [A-Za-z0-9_]+ are bare, others quoted', () => {
    expect(encode({ b: 1, 65: 2, '007': 3, true: 4, _: 5, 'a-b': 6, é: 7, '': 8 })).toBe(
      '{65,b,007,true,_,"a-b","é",""}:(2,1,3,4,5,6,7,8)',
    );
  });

  it('C7: int and float together infer @float; -0 is a float', () => {
    expect(encodeTyped({ v: [2, 0, -0, 1e15] })).toBe('{v@[float]}:([2,0,-0.0,1000000000000000])');
    expect(encodeTyped({ v: [2, 0, 100] })).toBe('{v@[int]}:([2,0,100])');
  });

  it('C9: map keys sorted, integers numerically, strings by code point', () => {
    const m = new Map<unknown, unknown>([[10, 2], [2n, 4], [-1, 6]]);
    expect(encode({ m })).toBe('{m@[:]}:([-1:6,2:4,10:2])');
    const t = new Map<unknown, unknown>([['b', 1], ['a', 3], ['10', 5]]);
    expect(encode({ t })).toBe('{t@[:]}:(["10":5,a:3,b:1])');
    // UTF-16 order would put U+1F600 (a surrogate pair) before U+FF5E.
    const s = new Map([['😀', 1], ['～', 2], ['a', 3], ['é', 4], ['Z', 5], ['𝄞', 6]]);
    expect(encode({ s })).toBe('{s@[:]}:([Z:5,a:3,é:4,～:2,𝄞:6,😀:1])');
    expect(decode(encode({ s }))).toEqual({ s });
    // Integer keys are safe-integer numbers or bigints; `1` and `1n` collide.
    expect(encode({ m: new Map<unknown, unknown>([[2 ** 53 - 1, 1], [2n ** 64n, 2]]) })).toBe(
      '{m@[:]}:([9007199254740991:1,18446744073709551616:2])',
    );
    for (const bad of [
      new Map([[1e20, 'x']]),
      new Map([[2 ** 53, 'x']]),
      new Map<unknown, unknown>([[1, 'a'], [1n, 'b']]),
      new Map<unknown, unknown>([[1n, 'a'], [2, 'c'], [1, 'b']]),
    ]) {
      expect(() => encode({ m: bad })).toThrow(AsunError);
      expect(() => encodePrettyTyped([{ m: bad }])).toThrow(AsunError);
    }
    // Map values are observed in written (key) order, also on the two-pass path.
    const objs = new Map([['b', { p: 1 }], ['a', { q: 2 }]]);
    expect(encode({ objs })).toBe('{objs@[:{q,p}]}:([a:(2,_),b:(_,1)])');
    expect(encode([{ n: { x: 1 }, objs }, { n: { x: 2, y: 3 }, objs: new Map() }])).toBe(
      '[{n@{x,y},objs@[:{q,p}]}]:((1,_),[a:(2,_),b:(_,1)]),((2,3),[])',
    );
  });

  it('C12: pretty is the canonical reflow of the compact text', () => {
    expect(encodePretty({ name: 'Ann', addr: { city: 'NYC', zip: 10001 }, tags: ['a', 'b'] })).toBe(
      '{name, addr@{city, zip}, tags@[]}:(Ann, (NYC, 10001), [a, b])',
    );
    expect(encodePrettyTyped([{ a: 1, m: new Map([['k', 1]]) }, { a: 2, m: new Map() }])).toBe(
      '[{a@int, m@[str:int]}]:\n  (1, [k:1]),\n  (2, [])',
    );
    // Groups up to 100 UTF-8 bytes stay inline ("é" is 2 bytes).
    expect(encodePretty({ s: 'é'.repeat(49) })).toBe(`{s}:(${'é'.repeat(49)})`);
    expect(encodePretty({ s: 'é'.repeat(49) + 'x' })).toBe(`{s}:\n  (\n    ${'é'.repeat(49)}x\n  )`);
    // Top-level plain arrays and scalars are copied verbatim.
    expect(encodePretty([1, [2, 3]])).toBe('[1,[2,3]]');
    expect(encodePretty('a, b')).toBe('"a, b"');
  });
});

// CANONICAL.md C13: depth = brackets open at once; 128 is accepted, 129 is not.
describe('nesting limit (C13)', () => {
  const objs = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = { a: v }; return v; };
  const arrs = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
  const maps = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = new Map([['k', v]]); return v; };
  const depth = (t: string): number => {
    let d = 0;
    let max = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t[i]!;
      if (c === '"') {
        for (i++; t[i] !== '"'; i++) if (t[i] === '\\') i++;
      } else if ('([{'.includes(c)) max = Math.max(max, ++d);
      else if (')]}'.includes(c)) d--;
    }
    return max;
  };
  const encoders = [encode, encodeTyped, encodePretty, encodePrettyTyped];

  it('encodes depth 128 and rejects depth 129', () => {
    const at = (d: number): unknown[] => [
      objs(d), // {a@{...}}:((...))
      [objs(d - 1)], // rows: the schema adds the outer [
      arrs(d), // top-level plain array
      { a: arrs(d - 1) }, // {a@[[...]]}
      { a: maps(d - 1) }, // {a@[:[:...]]}
      { a: [1, arrs(d - 2)] }, // mixed scalars and arrays: data deeper than the binding
      [{ a: [1] }, { a: [arrs(d - 2)] }], // rows whose data is deeper than the schema
    ];
    for (const v of at(128)) for (const f of encoders) expect(depth(f(v)), f.name).toBe(128);
    for (const v of at(129)) for (const f of encoders) expect(() => f(v), f.name).toThrow(AsunError);
  });

  it('decodes depth 128 and rejects depth 129', () => {
    const docs = (d: number): string[] => [
      '['.repeat(d) + ']'.repeat(d),
      '{a@'.repeat(d - 1) + '{a}' + '}'.repeat(d - 1) + ':' + '('.repeat(d) + '1' + ')'.repeat(d),
      '[' + '{a@'.repeat(d - 2) + '{a}' + '}'.repeat(d - 2) + ']:' + '('.repeat(d - 1) + '1' + ')'.repeat(d - 1),
      '{a}:(' + '['.repeat(d - 1) + ']'.repeat(d - 1) + ')', // data with no binding
      '{a@' + '['.repeat(d - 1) + ']'.repeat(d - 1) + '}:(_)', // binding only
      '{a@' + '[str:'.repeat(d - 2) + '[str:int]' + ']'.repeat(d - 2) + '}:(' + '[k:'.repeat(d - 1) + '1' + ']'.repeat(d - 1) + ')',
    ];
    for (const t of docs(128)) {
      expect(depth(t)).toBe(128);
      expect(() => decode(t), t.slice(0, 40)).not.toThrow();
    }
    for (const t of docs(129)) expect(() => decode(t), t.slice(0, 40)).toThrow(AsunError);
    // A 128-deep schema seen in a {schema}: document is cached; inside [...] it is depth 129.
    const s128 = '{a@'.repeat(127) + '{a}' + '}'.repeat(127);
    expect(() => decode(s128 + ':' + '('.repeat(128) + '1' + ')'.repeat(128))).not.toThrow();
    expect(() => decode('[' + s128 + ']:' + '('.repeat(128) + '1' + ')'.repeat(128))).toThrow(AsunError);
  });
});
