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

  it('decodes tuples without a schema as positional arrays', () => {
    expect(decode('{v,kids@[]}:(1,[(2,[]),(3,[])])')).toEqual({ v: 1, kids: [[2, []], [3, []]] });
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
    expect(decode('{m@[:]}:([a:1,1:x,"1":y])')).toEqual({ m: new Map<unknown, unknown>([['a', 1], [1, 'x'], ['1', 'y']]) });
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
    expect(encode({ a: null, b: undefined, c: 'null' })).toBe('{a,b,c}:\n(_,_,null)\n');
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
    expect(encode(rows)).toBe('[{id,addr@{city,zip}}]:\n(1,_),\n(2,(NYC,10001))\n');
    expect(encodeTyped(rows)).toBe('[{id@int,addr@{city@str,zip@int}}]:\n(1,_),\n(2,(NYC,10001))\n');
    expect(decode(encode(rows))).toEqual(rows);
    // keys missing from a row are written as _ (and decode as null)
    expect(encode([{ a: 1 }, { b: 'x' }])).toBe('[{a,b}]:\n(1,_),\n(_,x)\n');
  });

  it('emits scalar hints only for uniform fields in typed mode', () => {
    const rows = [{ i: 1, f: 1, s: 'x', b: true, m: 1, n: null }, { i: 2, f: 2.5, s: '2', b: false, m: 'x', n: null }];
    expect(encodeTyped(rows)).toBe('[{i@int,f@float,s@str,b@bool,m,n}]:\n(1,1,x,true,1,_),\n(2,2.5,"2",false,x,_)\n');
    expect(decode(encodeTyped(rows))).toEqual(rows);
    expect(encodeTyped({ v: [1, 'two', null] })).toBe('{v@[]}:\n([1,two,_])\n');
  });

  it('encodes Map values with a map binding', () => {
    const obj = { attrs: new Map([['age', 30], ['k:1', 2]]), ids: new Map([[1, 'one'], [-2, 'two']]), e: new Map() };
    expect(encode(obj)).toBe('{attrs@[:],ids@[:],e@[:]}:\n([age:30,"k:1":2],[1:one,-2:two],[])\n');
    expect(encodeTyped(obj)).toBe('{attrs@[str:int],ids@[int:str],e@[:]}:\n([age:30,"k:1":2],[1:one,-2:two],[])\n');
    expect(decode(encode(obj))).toEqual(obj);
    expect(decode(encodeTyped(obj))).toEqual(obj);
    const mixed = { m: new Map<unknown, unknown>([['1', 'a'], [1, 'b'], ['_', 'c']]) };
    expect(decode(encode(mixed))).toEqual(mixed);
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
    expect(encodeTyped({ a: 1, b: 'x' })).toBe('{a@int,b@str}:\n(1,x)\n');
    expect(encode({ a: 1, b: 'x' })).toBe('{a,b}:\n(1,x)\n');
    expect(encodeTyped({ a: 1, b: 'x' })).toBe('{a@int,b@str}:\n(1,x)\n');
    expect(encodeTyped({ a: 'y', b: 'x' })).toBe('{a@str,b@str}:\n(y,x)\n');
    expect(encodeTyped({ b: 'x', a: 1 })).toBe('{b@str,a@int}:\n(x,1)\n');
    expect(encodeTyped({ a: 1, b: { c: 2 } })).toBe('{a@int,b@{c@int}}:\n(1,(2))\n');
    expect(encodeTyped({ a: 1, b: null })).toBe('{a@int,b}:\n(1,_)\n');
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
