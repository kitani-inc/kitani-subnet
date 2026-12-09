import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { readSumsubConfig, sumsubClient } from '../src/sumsub';
import { signerMismatch } from '../src/identity-name';

function sandboxConfig() {
  const values: Record<string,string> = {
    SUMSUB_ENVIRONMENT: 'sandbox', SUMSUB_APP_TOKEN: 'sbx:fixture', SUMSUB_LEVEL_NAME: 'test',
    SUMSUB_SECRET_KEY: randomBytes(32).toString('hex'), SUMSUB_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
    SUMSUB_IDENTITY_KEY: randomBytes(32).toString('hex'),
  };
  return values;
}

test('the production integration rejects a sandbox token and a shared webhook secret', () => {
  const values = sandboxConfig();
  values.SUMSUB_ENVIRONMENT = 'production';
  expect(() => readSumsubConfig(k => values[k])).toThrow('environment mismatch');
  values.SUMSUB_ENVIRONMENT = 'sandbox';
  values.SUMSUB_WEBHOOK_SECRET = values.SUMSUB_SECRET_KEY;
  expect(() => readSumsubConfig(k => values[k])).toThrow('independent');
});

test('the portal accepts verification links only at approved HTTPS origins', async () => {
  const values = sandboxConfig();
  const config = readSumsubConfig(k => values[k])!;
  for (const url of ['https://api.sumsub.com/test', 'https://unrelated.example/test']) {
    const client = sumsubClient(config, async () => Response.json({url}));
    const link = client.link('fixture', 'https://provider.example/');
    if (url.startsWith('https://api.sumsub.com/')) expect(await link).toBe(url);
    else await expect(link).rejects.toThrow('unavailable');
  }
});

test('an individual agreement requires the verified document to match both names', () => {
  const agreement = {entity: 'Individual', legal_name: 'Jo Example', signer_name: 'Jo Example'};
  const info = {firstName:'Jo', lastName:'Example'};
  expect(signerMismatch(agreement,info)).toBeNull();
  expect(signerMismatch({...agreement,legal_name:'Other Person'},info)).toBe('identity_name_mismatch');
});
