import { createHmac } from 'node:crypto';
import { HttpError } from './operator';
import type { SumsubConfig } from './sumsub';

export type SumsubRequester = (url:string, init:RequestInit) => Promise<Response>;

export async function signedSumsubRequest(config: Pick<SumsubConfig,'token'|'secret'>, request: SumsubRequester,
  method: 'GET'|'POST', path:string, body = '') {
  const ts = String(Math.floor(Date.now()/1000));
  const signature = createHmac('sha256',config.secret).update(ts + method + path + body).digest('hex');
  const fail = () => new HttpError(503,'Verification service unavailable. Please try again shortly.');
  const response = await request('https://api.sumsub.com' + path, {
    method, redirect:'error', signal:AbortSignal.timeout(5000),
    headers:{'content-type':'application/json','accept-encoding':'identity','x-app-token':config.token,
      'x-app-access-ts':ts,'x-app-access-sig':signature}, ...(body && {body}),
  }).catch(() => { throw fail(); });
  if (!response.ok) { await response.body?.cancel(); throw fail(); }
  return response;
}
