// Diagnostic evidence of GPU access. Keep this state separate from exclusive device leases.
import { randomBytes } from 'node:crypto';
import type { Socket } from './hub';

export class OpenDevicePilot {
  private pending = new WeakMap<Socket, { hotkey: string; model: string; nonce: string; until: number; timer: ReturnType<typeof setTimeout> }>();
  private verifying = 0;
  private next = new Map<string, number>();
  private observations = new Map<string, { device: string; model: string; until: number }>();

  constructor(private volunteers: ReadonlySet<string> | null, private approved: () => Promise<ReadonlySet<string>>,
    private verify: (nonce: string, evidence: unknown[]) => Promise<string | null>,
    private record = (hotkey: string, model: string, outcome: string) =>
      console.info(JSON.stringify({ event: 'open_gpu_pilot', hotkey, model, outcome })),
    private now = Date.now) {
    if (volunteers && volunteers.size > 4) throw new Error('Select at most four open GPU pilot hotkeys');
  }

  async challenge(socket: Socket, hotkey: string, model: string, live: () => boolean) {
    const now = this.now();
    for (const [key, until] of this.next) if (until <= now) this.next.delete(key);
    for (const [key, o] of this.observations) if (o.until <= now) this.observations.delete(key);
    if ((this.volunteers && !this.volunteers.has(hotkey)) || this.next.has(hotkey)) return;
    this.next.set(hotkey, this.now() + 60_000);
    if (!(await this.approved()).has(hotkey) || !live()) return;
    const nonce = randomBytes(32).toString('hex');
    const timer = setTimeout(() => {
      if (this.pending.get(socket)?.nonce !== nonce) return;
      this.pending.delete(socket);
      this.record(hotkey, model, live() ? 'response_timeout' : 'session_ended');
    }, 60_000);
    timer.unref();
    this.pending.set(socket, { hotkey, model, nonce, until: this.now() + 60_000, timer });
    this.record(hotkey, model, 'challenge_sent');
    socket.send(JSON.stringify({ type: 'open_gpu_challenge', model, nonce }));
  }

  async observe(socket: Socket, evidence: unknown, live: () => boolean) {
    const p = this.pending.get(socket);
    this.pending.delete(socket);
    if (!p) return;
    clearTimeout(p.timer);
    if (!live() || this.now() >= p.until) return this.record(p.hotkey, p.model, 'response_expired');
    let device: string | null = null;
    if (!Array.isArray(evidence) || evidence.length !== 1) return this.record(p.hotkey, p.model, 'single_gpu_evidence_unavailable');
    if (this.verifying >= 4) return this.record(p.hotkey, p.model, 'verifier_busy');
    this.verifying++;
    try { device = await this.verify(p.nonce, evidence); }
    catch { return this.record(p.hotkey, p.model, 'verifier_unavailable'); }
    finally { this.verifying--; }
    if (!live() || this.now() >= p.until || !(await this.approved()).has(p.hotkey) || !live()) return;
    if (!device || !/^[a-f0-9]{64}$/.test(device)) return this.record(p.hotkey, p.model, 'identity_unavailable');
    const shared = [...this.observations].some(([key, o]) => key !== p.hotkey && o.until > this.now() &&
      o.model === p.model && o.device === device);
    const prior = this.observations.get(p.hotkey);
    const repeated = prior && prior.until > this.now() && prior.model === p.model;
    this.observations.set(p.hotkey, { device, model: p.model, until: this.now() + 15 * 60_000 });
    this.record(p.hotkey, p.model, shared ? 'shared_gpu_access' : repeated ?
      (prior.device === device ? 'same_device_reobserved' : 'device_changed') : 'gpu_access_observed');
  }
}
