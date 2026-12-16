import { FRAME_MS, VoiceQueue } from './voiceQueue.ts';

/** Sends what VoiceQueue holds, one frame every 20 ms on a monotonic clock, as sdkHelper.ts does for the SDK. */
export class VoicePacer {
  private readonly queue = new VoiceQueue();
  private readonly sendFrame: (frame: Buffer) => void;
  private timer?: NodeJS.Timeout;
  private sentFrames = 0;

  constructor(sendFrame: (frame: Buffer) => void) {
    this.sendFrame = sendFrame;
  }

  push(mulaw: Buffer): void {
    this.queue.push(mulaw, performance.now());
    if (!this.timer) this.run();
  }

  /** Stop, and say how it went in the words of sdkHelper.ts. */
  stop(): string {
    clearTimeout(this.timer);
    const { underruns, skippedFrames, droppedBytes } = this.queue;
    return (
      `voice talk stopped (${this.sentFrames} frames sent, ${underruns} underruns, ` +
      `${skippedFrames} quiet frames skipped, ${droppedBytes} bytes dropped for latency)`
    );
  }

  private run(): void {
    let due = performance.now() + FRAME_MS;
    const tick = () => {
      const frame = this.queue.next(performance.now());
      if (frame) {
        this.sendFrame(frame);
        this.sentFrames++;
      }
      due += FRAME_MS;
      const now = performance.now();
      // The event loop stalled: go on from now instead of bursting frames.
      if (due < now - 5 * FRAME_MS) due = now;
      this.timer = setTimeout(tick, Math.max(0, due - now));
    };
    this.timer = setTimeout(tick, FRAME_MS);
  }
}
