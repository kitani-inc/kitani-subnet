const encoder = new TextEncoder();
export const encodeEvent = (value: unknown) => encoder.encode(`data: ${JSON.stringify(value)}\n\n`);
export const DONE = encoder.encode('data: [DONE]\n\n');

/** Yields the data of each complete server-sent event; an unterminated trailing event is dropped. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n?/g, '\n');
      let end: number;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        const data = block.split('\n').filter(l => l === 'data' || l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, ''));
        if (data.length) yield data.join('\n');
      }
      if (done) break;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
