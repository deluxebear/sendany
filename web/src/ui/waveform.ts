import type { ColorScheme } from './theme';

const SAMPLE_COUNT = 48;

/** Live Arcade LED Equalizer Canvas for the active transfer session dock. */
export class ThroughputWaveform {
  private readonly samples = new Array<number>(SAMPLE_COUNT).fill(0);
  private peakBps = 0;
  private scheme: ColorScheme = 'dark';

  setAppearance(scheme: ColorScheme): void {
    this.scheme = scheme;
  }

  pushSample(bps: number): void {
    this.samples.shift();
    this.samples.push(Math.max(0, bps));
    if (bps > this.peakBps) {
      this.peakBps = bps;
    }
  }

  reset(): void {
    this.samples.fill(0);
    this.peakBps = 0;
  }

  getPeakBps(): number {
    return this.peakBps;
  }

  draw(canvas: HTMLCanvasElement): void {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(120, Math.round(rect.width || 280));
    const height = Math.max(36, Math.round(rect.height || 44));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const maxVal = Math.max(1024 * 1024, ...this.samples);
    this.drawArcadeEqualizer(ctx, width, height, maxVal);
    ctx.restore();
  }

  private drawArcadeEqualizer(
    ctx: CanvasRenderingContext2D,
    width: number,
    height: number,
    maxVal: number,
  ): void {
    const cols = 24;
    const gapX = 3;
    const colW = Math.max(4, (width - gapX * (cols - 1)) / cols);
    const blockH = 4;
    const blockGap = 2;
    const padY = 4;
    const maxRows = Math.max(4, Math.floor((height - padY * 2) / (blockH + blockGap)));
    const stride = SAMPLE_COUNT / cols;

    for (let c = 0; c < cols; c++) {
      const sIdx = Math.min(SAMPLE_COUNT - 1, Math.floor(c * stride + stride - 1));
      const v = this.samples[sIdx] ?? 0;
      const ratio = Math.min(1, Math.max(0, v / maxVal));
      const litRows = v > 0 ? Math.max(1, Math.round(ratio * maxRows)) : 0;
      const x = c * (colW + gapX);

      for (let r = 0; r < maxRows; r++) {
        const y = height - padY - (r + 1) * blockH - r * blockGap;
        const frac = r / Math.max(1, maxRows - 1);
        if (r < litRows) {
          ctx.fillStyle =
            frac > 0.78
              ? '#ff3e9d'
              : frac > 0.52
                ? '#ffd166'
                : frac > 0.25
                  ? '#39ff88'
                  : '#00e5ff';
          ctx.globalAlpha = 0.96;
        } else {
          ctx.fillStyle = this.scheme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(26,22,64,0.1)';
          ctx.globalAlpha = 1;
        }
        ctx.fillRect(x, y, colW, blockH);
      }
    }
    ctx.globalAlpha = 1;
  }
}
