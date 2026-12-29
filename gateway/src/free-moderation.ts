import {ApiError} from './lib/errors';

const prohibited = ['sexual/minors','illicit','illicit/violent','self-harm/instructions','harassment/threatening','hate/threatening'] as const;

export async function moderateFreeBatch(input: string[] | {type:"image_url";image_url:{url:string}}[], signal: AbortSignal, key: string, fetcher: typeof fetch = fetch): Promise<boolean[]> {
  try {
    const response = await fetcher('https://api.openai.com/v1/moderations', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      headers: {'content-type':'application/json', authorization:'Bearer '+key},
      body: JSON.stringify({model:'omni-moderation-latest', input}),
    });
    if (!response.ok) { await response.body?.cancel(); throw Error(); }
    const {results} = await response.json() as {results?: {categories?: Record<string,boolean>}[]};
    if (!Array.isArray(results) || results.length !== input.length) throw Error();
    return results.map(({categories}) => {
      if (!categories || prohibited.some(name => typeof categories[name] !== 'boolean')) throw Error();
      return prohibited.some(name => categories[name]);
    });
  } catch {
    throw new ApiError(503, 'Free moderation unavailable.');
  }
}
