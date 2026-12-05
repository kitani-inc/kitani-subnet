import { reportData } from './identity';

export interface AttestationFrame { type: 'attestation'; tdx_quote?: string; gpu_evidence?: unknown; event_log?: unknown }
export interface Verdict { ok: boolean; reason?: string; measurements?: Record<string, string>; gpus?: number; device?: string }

// These failures can be attributed to the submitted evidence. The attestor's
// quote_invalid and gpu_invalid catch-alls can also wrap PCS/NRAS outages.
const evidenceFailures = new Set([
  'missing_or_malformed_quote', 'malformed_hex', 'unparseable_quote', 'not_tdx',
  'not_td_report', 'debug_td', 'report_data_mismatch', 'unknown_image', 'no_gpus',
  'gpu_invalid:missing GPU evidence', 'gpu_invalid:malformed GPU evidence',
]);

export function confirmedAttestationFailure(verdict: Verdict): boolean {
  return verdict.ok === false && typeof verdict.reason === 'string' && evidenceFailures.has(verdict.reason);
}

/**
 * Client for the attestation service (attest/, Python). That service verifies the TDX quote
 * with Intel DCAP collateral via dcap-qvl, checks MRTD/RTMRs against the released-image
 * allowlist, and verifies GPU evidence with NVIDIA's verifier. This side only checks that the
 * service accepted it *for this nonce and session key*: the expected report_data is computed
 * here, never taken from the miner.
 */
export class Attestor {
  constructor(private url: string, private fetcher: typeof fetch = fetch) {}
  async verify(nonce: string, sessionKey: string, frame: AttestationFrame): Promise<Verdict> {
    if (typeof frame.tdx_quote !== 'string' || !/^[0-9a-f]+$/i.test(frame.tdx_quote) || frame.tdx_quote.length > 64_000)
      return { ok: false, reason: 'missing_or_malformed_quote' };
    try {
      const response = await this.fetcher(this.url + '/v1/verify', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tdx_quote: frame.tdx_quote, gpu_evidence: frame.gpu_evidence ?? null,
          nonce, expected_report_data: reportData(nonce, sessionKey) }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) return { ok: false, reason: `attest_service_${response.status}` };
      const verdict = await response.json() as Verdict;
      return verdict.ok === true ? verdict : { ok: false, reason: verdict.reason ?? 'rejected' };
    } catch { return { ok: false, reason: 'attest_service_unavailable' }; }
  }
}
