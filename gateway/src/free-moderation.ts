import {ApiError} from './lib/errors';

const prohibited = ['sexual/minors','illicit','illicit/violent','self-harm/instructions','harassment/threatening','hate/threatening'] as const;

// Only the upstream adapter can signal an outage. Never infer it from customer input.
export class ModerationOutage extends Error {
  constructor(readonly reason:'quota'|'upstream'|'timeout'){super(reason);}
}

export async function moderateFreeBatch(input: string[] | {type:"image_url";image_url:{url:string}}[], signal: AbortSignal, key: string, fetcher: typeof fetch = fetch): Promise<boolean[]> {
  const timeout=AbortSignal.timeout(6500);
  try {
    const response = await fetcher('https://api.openai.com/v1/moderations', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, timeout]),
      headers: {'content-type':'application/json', authorization:'Bearer '+key},
      body: JSON.stringify({model:'omni-moderation-latest', input}),
    });
    if (response.status===429 || response.status>=500) {
      await response.body?.cancel().catch(()=>{});
      throw new ModerationOutage(response.status===429?'quota':'upstream');
    }
    if (!response.ok) { await response.body?.cancel(); throw Error(); }
    const {results} = await response.json() as {results?: {categories?: Record<string,boolean>}[]};
    if (!Array.isArray(results) || results.length !== input.length) throw Error();
    return results.map(({categories}) => {
      if (!categories || prohibited.some(name => typeof categories[name] !== 'boolean')) throw Error();
      return prohibited.some(name => categories[name]);
    });
  } catch (error) {
    signal.throwIfAborted();
    if(error instanceof ModerationOutage)throw error;
    if(timeout.aborted && error===timeout.reason)throw new ModerationOutage('timeout');
    throw new ApiError(503, 'Free moderation unavailable.');
  }
}
