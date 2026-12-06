import { expect, test } from 'bun:test';
import { Limiter } from '../src/app';

test('address churn cannot reset active limits; expired addresses release capacity', () => {
  let now = 0;
  const limiter = new Limiter(2, 1000, () => now);
  expect(limiter.take('limited')).toBe(true);
  expect(limiter.take('limited')).toBe(true);
  for (let i = 0; i < 9999; i++) expect(limiter.take('address-' + i)).toBe(true);
  expect(limiter.take('overflow')).toBe(false);
  expect(limiter.take('limited')).toBe(false);
  expect(limiter.take('address-0')).toBe(true);
  expect(limiter.take('address-0')).toBe(false);
  now = 1000;
  expect(limiter.take('overflow')).toBe(true);
  expect(limiter.take('limited')).toBe(true);
});
