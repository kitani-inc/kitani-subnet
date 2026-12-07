// Watches two normally routed streams. The observer gets cumulative counts only.
// Each handle belongs to one dispatch, so retries and a second target stream cannot be spliced in.
type Snapshot = {at: number; tokens: number};
type Window = {tokens: number; ms: number; tps: number};
type Reading = {before: Window; during: Window; after: Window};
type Meter = () => number | null;
export type StreamTap = {output(): void; end(ok: boolean): void};
const minMs = 750;
function window(a: Snapshot, b: Snapshot): Window | undefined {
  const ms=b.at-a.at, tokens=b.tokens-a.tokens;
  if (ms >= minMs && tokens >= 0) return {tokens, ms, tps:1000*tokens/ms};
}

export class PassivePair {
  private target?: {meter: Meter; first?: Snapshot};
  private baseline?: Window;
  private peerFirst?: Snapshot;
  private peerEnd?: Snapshot;
  private overlap?: Window;
  reading?: Reading;
  held = false;
  eligibleTargetStarts = 0;
  eligiblePeerStarts = 0;

  constructor(private targetKey: string, private model: string,
    private hold: () => boolean, private finish: (reason: string) => void,
    private now: () => number = () => performance.now()) {}

  private sample(): Snapshot | undefined {
    // An instrumentation failure must never propagate into a customer stream.
    try {
      const at=this.now(), tokens=this.target?.meter();
      if (typeof tokens==='number' && Number.isSafeInteger(tokens) && tokens>=0) return {at,tokens};
    } catch {}
    this.finish('counter_unavailable');
  }

  start(key: string, model: string, meter: Meter | undefined, existingStreams: number): StreamTap | undefined {
    if (this.held) { this.finish('other_work_started'); return; }
    if (model!==this.model || !meter) { this.target=undefined; return; }
    if (key===this.targetKey) {
      this.eligibleTargetStarts++;
      this.target=undefined;
      if (existingStreams!==0) return;
      const target: {meter: Meter; first?: Snapshot} = {meter};
      this.target=target;
      return {
        output: () => {
          if (this.target!==target) return;
          if (!target.first) { target.first=this.sample(); return; }
          if (!this.peerEnd || this.now()-this.peerEnd.at<minMs) return;
          const end = this.sample();
          const after = end && window(this.peerEnd,end);
          if (after && after.tokens>=8 && this.baseline && this.overlap) {
            this.reading={before:this.baseline,during:this.overlap,after};
            this.finish('measured');
          }
        },
        end: () => {
          if (this.target!==target) return;
          this.target=undefined;
          if (this.held) this.finish('target_ended_before_recovery');
        },
      };
    }
    this.eligiblePeerStarts++;
    const first=this.target?.first;
    if (existingStreams!==1 || !first || this.now()-first.at<minMs) { this.target=undefined; return; }
    const start = this.sample();
    this.baseline=start && window(first,start);
    if (!this.baseline || this.baseline.tokens<8) { this.target=undefined; return; }
    if (!this.hold()) { this.target=undefined; return; }
    this.held=true;
    let lastOutput: number | undefined;
    return {
      output: () => { this.peerFirst ??= this.sample(); lastOutput=this.now(); },
      end: ok => {
        if (!ok || !this.peerFirst || lastOutput===undefined || this.now()-lastOutput>500 || lastOutput-this.peerFirst.at<minMs) {
          this.finish('insufficient_peer_decode'); return;
        }
        this.peerEnd=this.sample();
        this.overlap=this.peerEnd && window(this.peerFirst,this.peerEnd);
        if (!this.overlap) this.finish('insufficient_overlap');
      },
    };
  }

  release() { this.target=undefined; }
}
