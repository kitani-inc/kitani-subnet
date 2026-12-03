import type { SQL } from 'bun';
import { ApiError } from './lib/errors';

/**
 * Model context windows from the shared models table. Billing is api2's job: this only fits a request
 * to the window before it is sent to a miner.
 */
export class ContextLimits {
  private context = new Map<string, number>();
  constructor(private sql: SQL) {}

  /** An explicit max_tokens that cannot fit is an error; the default output budget is clamped instead. */
  async checkContext(model: string, inputTokens: number, outputTokens: number, explicit = true): Promise<number> {
    let limit = this.context.get(model);
    if (limit === undefined) {
      const [row] = await this.sql`SELECT context_length FROM models WHERE id=${model}`;
      limit = row ? Number(row.context_length) : 0; this.context.set(model, limit);
    }
    if (limit <= 0 || inputTokens + outputTokens <= limit) return outputTokens;
    if (!explicit && limit - inputTokens >= 1) return limit - inputTokens;
    throw new ApiError(400, `This request needs about ${inputTokens + outputTokens} tokens but ${model} has a ${limit}-token context window.`, 'context_length_exceeded');
  }
}
