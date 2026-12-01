const STORAGE_SOUND_KEY = 'sendany_sound_enabled';

/** Zero-asset 8-bit/16-bit Arcade Web Audio synthesizer for the file transfer game UI. */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private enabled: boolean;
  private unlocked = false;
  private lastMilestoneAt = 0;

  constructor() {
    const saved = localStorage.getItem(STORAGE_SOUND_KEY);
    this.enabled = saved !== 'false';

    const unlock = () => {
      this.unlocked = true;
      if (this.enabled) {
        this.ensureContext();
      }
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      window.removeEventListener('change', unlock);
    };
    window.addEventListener('pointerdown', unlock, { once: true, passive: true });
    window.addEventListener('keydown', unlock, { once: true, passive: true });
    window.addEventListener('change', unlock, { once: true, passive: true });
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    this.enabled = next;
    localStorage.setItem(STORAGE_SOUND_KEY, next ? 'true' : 'false');
    if (next && this.unlocked) {
      this.playTone(659.25, 0.06, 'square', 0.026);
      this.playTone(987.77, 0.09, 'square', 0.026, 0.055);
    }
  }

  toggle(): boolean {
    this.unlocked = true;
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  /** 8-bit coin / player-join chime when a new peer enters the arena. */
  playPeerJoin(): void {
    if (!this.canPlay()) return;
    this.playTone(987.77, 0.06, 'square', 0.03);
    this.playTone(1318.51, 0.14, 'square', 0.03, 0.055);
  }

  /** Crisp target-lock pip on peer card hover. */
  playHoverLock(): void {
    if (!this.canPlay()) return;
    this.playTone(880, 0.028, 'square', 0.016);
  }

  /** Arcade select/confirm blip when opening a peer dock. */
  playSelect(): void {
    if (!this.canPlay()) return;
    this.playTone(523.25, 0.045, 'square', 0.028);
    this.playTone(783.99, 0.065, 'square', 0.026, 0.042);
  }

  /** Attention-grabbing 2-pulse "Incoming Mission!" chime for incoming file offers. */
  playIncomingOffer(): void {
    if (!this.canPlay()) return;
    this.playTone(783.99, 0.065, 'square', 0.028, 0);
    this.playTone(1046.5, 0.07, 'square', 0.028, 0.068);
    this.playTone(1318.51, 0.14, 'triangle', 0.04, 0.14);
  }

  /** Warp-rocket launch sweep when a transfer starts / launches. */
  playTransferStart(): void {
    if (!this.canPlay()) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(240, now);
    osc.frequency.exponentialRampToValueAtTime(1320, now + 0.16);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.036, now + 0.018);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.19);

    this.playTone(523.25, 0.05, 'square', 0.022, 0.02);
    this.playTone(783.99, 0.08, 'square', 0.024, 0.07);
  }

  /** Rising 8-bit charge coin blip at 25%, 50%, 75% transfer milestones (throttled). */
  playTransferMilestone(quarter: 1 | 2 | 3): void {
    if (!this.canPlay()) return;
    const nowMs = performance.now();
    if (nowMs - this.lastMilestoneAt < 220) return;
    this.lastMilestoneAt = nowMs;

    const freq = quarter === 1 ? 523.25 : quarter === 2 ? 659.25 : 783.99;
    this.playTone(freq, 0.05, 'square', 0.022);
    this.playTone(freq * 1.5, 0.065, 'triangle', 0.024, 0.04);
  }

  /** Classic retro 4-note pause chime. */
  playTransferPause(): void {
    if (!this.canPlay()) return;
    this.playTone(1318.51, 0.05, 'square', 0.024, 0);
    this.playTone(1046.5, 0.05, 'square', 0.024, 0.055);
    this.playTone(1318.51, 0.05, 'square', 0.024, 0.11);
    this.playTone(1046.5, 0.075, 'square', 0.024, 0.165);
  }

  /** Quick rising unpause engage chime. */
  playTransferResume(): void {
    if (!this.canPlay()) return;
    this.playTone(523.25, 0.045, 'square', 0.024, 0);
    this.playTone(659.25, 0.045, 'square', 0.024, 0.045);
    this.playTone(783.99, 0.08, 'square', 0.026, 0.09);
  }

  /** Descending game-abort tone on cancel, reject, error, or blocked refresh. */
  playTransferAbort(): void {
    if (!this.canPlay()) return;
    this.playTone(392.0, 0.065, 'sawtooth', 0.026, 0);
    this.playTone(293.66, 0.07, 'sawtooth', 0.026, 0.068);
    this.playTone(196.0, 0.13, 'sawtooth', 0.024, 0.14);
  }

  /** 8-bit Stage Clear arpeggio with S/SSS bonus high-octave sparkle. */
  playComplete(grade?: string): void {
    if (!this.canPlay()) return;
    this.playTone(523.25, 0.06, 'square', 0.03, 0);
    this.playTone(659.25, 0.06, 'square', 0.03, 0.058);
    this.playTone(783.99, 0.06, 'square', 0.03, 0.116);
    this.playTone(1046.5, 0.16, 'square', 0.034, 0.174);

    if (grade === 'S' || grade === 'SSS') {
      this.playTone(1318.51, 0.065, 'triangle', 0.034, 0.22);
      this.playTone(1567.98, 0.07, 'triangle', 0.034, 0.28);
      this.playTone(2093.0, 0.18, 'triangle', 0.038, 0.34);
    }
  }

  /** Triumphant 6-note Level-Up fanfare (optionally delayed after completion chord). */
  playLevelUp(delayOffsetSec = 0): void {
    if (!this.canPlay()) return;
    const notes = [659.25, 783.99, 1318.51, 1046.5, 1174.66, 1567.98];
    notes.forEach((freq, idx) => {
      this.playTone(
        freq,
        idx === notes.length - 1 ? 0.22 : 0.068,
        'square',
        0.032,
        delayOffsetSec + idx * 0.066,
      );
    });
  }

  /** Crisp retro dialogue blips for text chat messages. */
  playChatSend(): void {
    if (!this.canPlay()) return;
    this.playTone(698.46, 0.04, 'square', 0.022, 0);
    this.playTone(1046.5, 0.06, 'triangle', 0.028, 0.038);
  }

  playChatReceive(): void {
    if (!this.canPlay()) return;
    this.playTone(587.33, 0.045, 'triangle', 0.028, 0);
    this.playTone(880.0, 0.07, 'triangle', 0.028, 0.045);
  }

  /** Tactile switch beep for Dark/Light or relay mode toggles. */
  playToggle(): void {
    if (!this.canPlay()) return;
    this.playTone(440, 0.045, 'square', 0.022, 0);
    this.playTone(659.25, 0.065, 'square', 0.022, 0.042);
  }

  private canPlay(): boolean {
    return this.enabled && this.unlocked;
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      try {
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  private playTone(
    freq: number,
    durationSec: number,
    type: OscillatorType,
    peakGain: number,
    delaySec = 0,
  ): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const start = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);

    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(Math.min(0.08, peakGain), start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + durationSec + 0.01);
  }
}
