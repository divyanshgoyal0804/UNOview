import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseCsv, parseXlsx, toCsv, toXlsx, zip } from '../src/modules/workforce/tabular.js';

describe('csv', () => {
  it('parses quotes, embedded commas, newlines and a BOM', () => {
    expect(parseCsv('﻿a,b\r\n"x,1","he said ""hi""\nok"\n,\n')).toEqual([
      ['a', 'b'],
      ['x,1', 'he said "hi"\nok'],
    ]);
  });
  it('neutralises spreadsheet formulas on export', () => {
    expect(toCsv([['=HYPERLINK("x")', '+1', '@a', 'plain,comma', 5, null]])).toBe(`"'=HYPERLINK(""x"")",'+1,'@a,"plain,comma",5,\r\n`);
  });
});

describe('xlsx', () => {
  const rows = [
    ['Employee ID', 'Name', 'Mins'],
    ['E1', 'Asha <R&D>', '480'],
    ['E2', '', '0'],
  ];
  it('round-trips a sheet it wrote', () => {
    expect(parseXlsx(toXlsx(rows))).toEqual(rows);
  });
  it('reads shared strings from a deflated workbook (how Excel saves)', () => {
    const buf = zip([
      { name: 'xl/sharedStrings.xml', data: Buffer.from('<sst><si><t>Name</t></si><si><r><t>Ra</t></r><r><t>vi</t></r></si></sst>') },
      { name: 'xl/worksheets/sheet1.xml', data: Buffer.from('<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="3"><c r="B3" t="s"><v>1</v></c><c r="C3"><v>12</v></c></row></sheetData></worksheet>') },
    ], (d) => ({ method: 8, body: deflateRawSync(d) }));
    expect(parseXlsx(buf)).toEqual([['Name'], ['', 'Ravi', '12']]);
  });
  it('rejects files that are not workbooks or expand too far', () => {
    expect(() => parseXlsx(Buffer.from('nope'))).toThrow(/xlsx/i);
    const bomb = zip([{ name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(30 * 1024 * 1024) }], (d) => ({ method: 8, body: deflateRawSync(d) }));
    expect(() => parseXlsx(bomb)).toThrow(/large/i);
  });
});
