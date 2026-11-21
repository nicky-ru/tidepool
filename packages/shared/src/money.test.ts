import { expect, test } from 'vitest';
import { parseUsdc } from './index.js';
test('USDC precision never rounds or accepts fractional atomic units', () => {
  expect(parseUsdc('9007199254740993.000001')).toBe(9007199254740993000001n);
  expect(() => parseUsdc('0.0000001')).toThrow();
  expect(() => parseUsdc('-1')).toThrow();
});
