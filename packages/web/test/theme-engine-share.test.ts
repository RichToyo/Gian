// v0.8.4 custom theme Share / Import: the parser accepts comma-separated hex
// colour strings (4, 8 or 10 values; `#` optional; whitespace tolerated;
// 3- or 6-digit hex; any case) and rejects everything else with a reason.

import { describe, expect, it } from 'vitest';
import { formatShare, LONG_FORM_POSITIONS, parseImport } from '../src/theme-engine/share.js';

const FOUR = ['#112233', '#445566', '#778899', '#AABBCC'] as const;
const ok = (text: string) => {
  const result = parseImport(text);
  if (!result.ok) throw new Error(`expected ok for ${JSON.stringify(text)}: ${JSON.stringify(result.error)}`);
  return result.colors;
};
const err = (text: string) => {
  const result = parseImport(text);
  if (result.ok) throw new Error(`expected an error for ${JSON.stringify(text)}`);
  return result.error;
};

describe('formatShare', () => {
  it('joins the four slot colours in order, upper case, no spaces', () => {
    expect(formatShare(['#262a6b', '#3D5AFE', '#455c00', '#E53935'])).toBe('#262A6B,#3D5AFE,#455C00,#E53935');
  });

  it('round-trips through Import', () => {
    expect(ok(formatShare(FOUR))).toEqual(FOUR);
  });
});

describe('parseImport: four values', () => {
  it('maps four values in slot order', () => {
    expect(ok('#112233,#445566,#778899,#AABBCC')).toEqual(FOUR);
  });

  it('treats # as optional, per value', () => {
    expect(ok('112233,#445566,778899,#aabbcc')).toEqual(FOUR);
    expect(ok('112233,445566,778899,aabbcc')).toEqual(FOUR);
  });

  it('is case-insensitive and normalises to upper case', () => {
    expect(ok('#aAbBcC,#AABBCC,#aabbcc,#AaBbCc')).toEqual(['#AABBCC', '#AABBCC', '#AABBCC', '#AABBCC']);
  });

  it('expands 3-digit hex', () => {
    expect(ok('#123,abc,#FfF,000')).toEqual(['#112233', '#AABBCC', '#FFFFFF', '#000000']);
  });

  it('tolerates whitespace around values and around the whole string', () => {
    expect(ok('  #112233 ,\t#445566,\n#778899 ,  #AABBCC\n')).toEqual(FOUR);
    expect(ok('#112233, #445566, #778899, #AABBCC')).toEqual(FOUR);
  });
});

describe('parseImport: eight and ten values', () => {
  const values = Array.from({ length: 10 }, (_, i) => `#${String(i).repeat(6)}`);

  it('reads positions 1, 3, 7 and 8', () => {
    expect(LONG_FORM_POSITIONS).toEqual([1, 3, 7, 8]);
    expect(ok(values.slice(0, 8).join(','))).toEqual(['#000000', '#222222', '#666666', '#777777']);
    expect(ok(values.join(','))).toEqual(['#000000', '#222222', '#666666', '#777777']);
  });

  it('applies the same value rules to every position, read or not', () => {
    const bad = [...values];
    bad[1] = 'nope';
    expect(err(bad.join(','))).toEqual({ code: 'value', position: 2, value: 'nope' });
    expect(ok(values.map(value => value.slice(1, 4)).join(', '))).toEqual(['#000000', '#222222', '#666666', '#777777']);
  });
});

describe('parseImport: rejections', () => {
  it('rejects an empty or blank string', () => {
    expect(err('')).toEqual({ code: 'empty' });
    expect(err('   \n\t ')).toEqual({ code: 'empty' });
  });

  it('rejects every count other than 4, 8 and 10', () => {
    for (let count = 1; count <= 14; count++) {
      const text = Array.from({ length: count }, () => '#123456').join(',');
      if (count === 4 || count === 8 || count === 10) expect(parseImport(text).ok).toBe(true);
      else expect(err(text)).toEqual({ code: 'count', count });
    }
  });

  it('counts empty fields (trailing, leading, doubled commas)', () => {
    expect(err('#112233,#445566,#778899,#AABBCC,')).toEqual({ code: 'count', count: 5 });
    expect(err(',#112233,#445566,#778899')).toEqual({ code: 'value', position: 1, value: '' });
    expect(err('#112233,,#778899,#AABBCC')).toEqual({ code: 'value', position: 2, value: '' });
  });

  it('rejects other separators', () => {
    expect(err('#112233;#445566;#778899;#AABBCC')).toEqual({ code: 'count', count: 1 });
    expect(err('#112233 #445566 #778899 #AABBCC')).toEqual({ code: 'count', count: 1 });
  });

  it.each([
    ['1', '#1'],
    ['2', '#12'],
    ['4', '#1234'],
    ['5', '#12345'],
    ['7', '#1234567'],
    ['8 (alpha)', '#12345678'],
    ['non-hex', '#12345g'],
    ['double #', '##123456'],
    ['inner space', '#12 3456'],
    ['a colour name', 'teal'],
    ['a CSS function', 'rgb(1 2 3)'],
    ['0x prefix', '0x123456'],
    ['bare #', '#'],
  ])('rejects a malformed value (%s) and names its position', (_label, value) => {
    for (let position = 1; position <= 4; position++) {
      const parts: string[] = [...FOUR];
      parts[position - 1] = value;
      expect(err(parts.join(','))).toEqual({ code: 'value', position, value });
    }
  });

  it('reports the first bad value only, cut to 24 characters', () => {
    const long = 'x'.repeat(40);
    expect(err(`#112233,${long},nope,#AABBCC`)).toEqual({ code: 'value', position: 2, value: 'x'.repeat(24) });
  });

  it('checks the count before the values', () => {
    expect(err('nope,nope,nope')).toEqual({ code: 'count', count: 3 });
  });
});
