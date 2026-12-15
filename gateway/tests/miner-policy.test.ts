import {expect, test} from 'bun:test';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

test('gateway source contains no literal miner addresses or individual UID exceptions', () => {
  const root = join(import.meta.dir, '../src');
  const violations: string[] = [];
  for (const file of readdirSync(root, {recursive: true, encoding: 'utf8'})) {
    if (!file.endsWith('.ts')) continue;
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      // UID 0 has a protocol role as the burn destination. netuid identifies a subnet.
      if (/5[1-9A-HJ-NP-Za-km-z]{47}/.test(line) || /\buid\s*(?:[!=]==?\s*)?[1-9]\d*/i.test(line)) {
        violations.push(`${file}:${i + 1}`);
      }
    });
  }
  expect(violations).toEqual([]);
});
