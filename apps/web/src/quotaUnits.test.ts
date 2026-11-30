import { describe, expect, it } from 'vitest';
import { fromBytes, toBytes } from './quotaUnits';

describe('quota units', () => {
  it('converts amounts to bytes', () => {
    expect(toBytes('10', 'GB')).toBe(10 * 1024 ** 3);
    expect(toBytes(' 1.5 ', 'GB')).toBe(1.5 * 1024 ** 3);
    expect(toBytes('2,5', 'MB')).toBe(2.5 * 1024 ** 2);
    expect(toBytes('1', 'TB')).toBe(1024 ** 4);
  });
  it('rejects empty, zero, negative and absurd values', () => {
    for (const bad of ['', 'abc', '0', '-3', 'Infinity', '1e400']) expect(toBytes(bad, 'GB'), bad).toBeNull();
    expect(toBytes('99999999999', 'TB')).toBeNull(); // beyond a safe integer
  });
  it('picks a natural unit for display and round-trips', () => {
    expect(fromBytes(5 * 1024 ** 3)).toEqual({ value: '5', unit: 'GB' });
    expect(fromBytes(512 * 1024 ** 2)).toEqual({ value: '512', unit: 'MB' });
    expect(fromBytes(2 * 1024 ** 4)).toEqual({ value: '2', unit: 'TB' });
    expect(fromBytes(1.5 * 1024 ** 3)).toEqual({ value: '1.5', unit: 'GB' });
    const { value, unit } = fromBytes(7 * 1024 ** 3);
    expect(toBytes(value, unit)).toBe(7 * 1024 ** 3);
  });
});
