import { describe, expect, it } from 'vitest';
import { printable } from '../../src/cli/common.js';
import { MAX_CSV_BYTES, exportSummary, payloadHash } from '../../src/policy/approval.js';

describe('exportSummary', () => {
  it('summarizes at the 65536-byte cap and refuses one byte over', () => {
    // Header "c\r\n" is 3 bytes, the row adds its cell and 2 more.
    const at = (length: number) => exportSummary({ columns: ['c'], rows: [['x'.repeat(length)]] });
    expect(at(MAX_CSV_BYTES - 5)?.byteSize).toBe(MAX_CSV_BYTES);
    expect(at(MAX_CSV_BYTES - 4)).toBeUndefined();
  });

  it('quotes what CSV requires and keeps empty apart from null', () => {
    const summary = exportSummary({ columns: ['a', 'b', 'c'], rows: [['', null, 'x\ny']] });
    expect(summary?.byteSize).toBe(Buffer.byteLength('a,b,c\r\n"",,"x\ny"\r\n'));
  });
});

describe('payloadHash', () => {
  const action = { actionType: 'UPDATE_STATUS', targetId: 't', targetVersion: 1, taskId: 'k', tenantId: 'n', payload: { a: 1, b: 2 } };

  it('ignores key order and changes with every covered field', () => {
    const base = payloadHash(action).toString('hex');
    expect(payloadHash({ ...action, payload: { b: 2, a: 1 } }).toString('hex')).toBe(base);
    const changes = { actionType: 'x', targetId: 'x', targetVersion: 2, taskId: 'x', tenantId: 'x', payload: {} };
    for (const [name, value] of Object.entries(changes)) {
      expect(payloadHash({ ...action, [name]: value }).toString('hex'), name).not.toBe(base);
    }
  });
});

describe('printable', () => {
  it('leaves only printable ASCII', () => {
    const hidden = [0, 10, 13, 27, 127, 0x9b, 0xad, 0x200b, 0x200d, 0x202e, 0x2066, 0x2028, 0xfeff, 0xd800];
    for (const unit of hidden) {
      expect(printable(String.fromCharCode(unit))).toBe(`\\u${unit.toString(16).padStart(4, '0')}`);
    }
    expect(printable('plain "text" {1}')).toBe('plain "text" {1}');
  });
});
