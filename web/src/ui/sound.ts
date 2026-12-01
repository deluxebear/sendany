import type { ThemeStyle } from './theme';

const STORAGE_SOUND_KEY = 'sendany_sound_enabled';

/** Zero-asset Web Audio tactile sound synthesizer (lazy-activated on user gesture). */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private enabled: boolean;
  private unlocked = false;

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
    };
    window.addEventListener('pointerdown', unlock, { once: true, passive: true });
    window.addEventListener('keydown', unlock, { once: true, passive: true });
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(next: boolean): void {
    this.enabled = next;
    localStorage.setItem(STORAGE_SOUND_KEY, next ? 'true' : 'false');
    if (next && this.unlocked) {
      this.playTone(587.33, 0.08, 'sine', 0.045);
    }
  }

  toggle(): boolean {
    this.setEnabled(!this.enabled);
    return this.enabled;
  }

  playPeerJoin(theme: ThemeStyle): void {
    if (!this.canPlay()) return;
    if (theme === 'arcade') {
      // 8-bit coin / player-join chime
      this.playTone(987.77, 0.06, 'square', 0.032);
      this.playTone(1318.51, 0.14, 'square', 0.032, 0.055);
    } else if (theme === 'radar') {
      this.playTone(980, 0.14, 'sine', 0.045);
      this.playTone(1320, 0.12, 'sine', 0.035, 0.06);
    } else if (theme === 'tactile') {
      this.playTone(340, 0.055, 'triangle', 0.055);
      this.playTone(510, 0.065, 'triangle', 0.045, 0.045);
    } else {
      this.playTone(523.25, 0.12, 'sine', 0.04);
      this.playTone(659.25, 0.16, 'sine', 0.04, 0.065);
    }
  }

  playSelect(theme: ThemeStyle): void {
    if (!this.canPlay()) return;
    if (theme === 'arcade') {
      this.playTone(523.25, 0.045, 'square', 0.03);
      this.playTone(783.99, 0.06, 'square', 0.028, 0.04);
    } else if (theme === 'tactile') {
      this.playTone(280, 0.045, 'triangle', 0.06);
    } else if (theme === 'radar') {
      this.playTone(860, 0.06, 'sine', 0.04);
    } else {
      this.playTone(480, 0.07, 'sine', 0.038);
    }
  }

  playHoverLock(theme: ThemeStyle): void {
    if (!this.canPlay()) return;
    if (theme === 'arcade') {
      this.playTone(880, 0.028, 'square', 0.018);
      return;
    }
    const freq = theme === 'radar' ? 1120 : theme === 'tactile' ? 420 : 620;
    this.playTone(freq, 0.045, theme === 'tactile' ? 'triangle' : 'sine', 0.028);
  }

  playLaunch(theme: ThemeStyle): void {
    if (!this.canPlay()) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = theme === 'arcade' ? 'sawtooth' : theme === 'tactile' ? 'triangle' : 'sine';
    const startFreq = theme === 'arcade' ? 240 : theme === 'radar' ? 520 : theme === 'tactile' ? 320 : 390;
    const endFreq = theme === 'arcade' ? 1380 : theme === 'radar' ? 1240 : theme === 'tactile' ? 760 : 880;
    osc.frequency.setValueAtTime(startFreq, now);
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + 0.16);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(theme === 'arcade' ? 0.042 : 0.06, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.19);
  }

  playComplete(theme: ThemeStyle): void {
    if (!this.canPlay()) return;
    if (theme === 'arcade') {
      // 8-bit Stage Clear arpeggio (C5 - E5 - G5 - C6)
      this.playTone(523.25, 0.065, 'square', 0.032, 0);
      this.playTone(659.25, 0.065, 'square', 0.032, 0.06);
      this.playTone(783.99, 0.065, 'square', 0.032, 0.12);
      this.playTone(1046.5, 0.18, 'square', 0.036, 0.18);
    } else if (theme === 'tactile') {
      this.playTone(523.25, 0.07, 'triangle', 0.055);
      this.playTone(659.25, 0.07, 'triangle', 0.05, 0.065);
      this.playTone(1046.5, 0.14, 'sine', 0.045, 0.13);
    } else if (theme === 'radar') {
      this.playTone(783.99, 0.09, 'sine', 0.045);
      this.playTone(1174.66, 0.16, 'sine', 0.05, 0.075);
    } else {
      this.playTone(587.33, 0.1, 'sine', 0.045);
      this.playTone(783.99, 0.12, 'sine', 0.045, 0.07);
      this.playTone(1046.5, 0.2, 'sine', 0.045, 0.14);
    }
  }

  playLevelUp(): void {
    if (!this.canPlay()) return;
    const notes = [659.25, 783.99, 1318.51, 1046.5, 1174.66, 1567.98];
    notes.forEach((freq, idx) => {
      this.playTone(freq, idx === notes.length - 1 ? 0.22 : 0.07, 'square', 0.034, idx * 0.068);
    });
  }

  playThemeSwitch(): void {
    if (!this.canPlay()) return;
    this.playTone(440, 0.05, 'triangle', 0.045);
    this.playTone(660, 0.07, 'sine', 0.04, 0.04);
  }

  private canPlay(): boolean {
    return this.enabled && this.unlocked;
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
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
