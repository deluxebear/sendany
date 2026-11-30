import type { ColorScheme, ThemeStyle } from './theme';

const SAMPLE_COUNT = 48;

/** Live Canvas throughput waveform for the active P2P transfer session dock. */
export class ThroughputWaveform {
  private readonly samples = new Array<number>(SAMPLE_COUNT).fill(0);
  private peakBps = 0;
  private theme: ThemeStyle = 'orbit';
  private scheme: ColorScheme = 'light';

  setAppearance(theme: ThemeStyle, scheme: ColorScheme): void {
    this.theme = theme;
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
    const padY = 5;
    const usableH = height - padY * 2;
    const stepX = width / (SAMPLE_COUNT - 1);

    const lineColor =
      this.theme === 'radar'
        ? this.scheme === 'dark'
          ? '#00f59b'
          : '#0b7a75'
        : this.theme === 'tactile'
          ? '#ff4d00'
          : '#ff5d3a';

    // Subtle baseline / grid
    ctx.strokeStyle =
      this.scheme === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(20, 33, 61, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height - padY);
    ctx.lineTo(width, height - padY);
    ctx.stroke();

    const points = this.samples.map((v, i) => ({
      x: i * stepX,
      y: height - padY - (v / maxVal) * usableH,
    }));

    // Fill area
    ctx.beginPath();
    ctx.moveTo(0, height - padY);
    if (this.theme === 'tactile') {
      // Stepped industrial oscilloscope silhouette
      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (i > 0) ctx.lineTo(pt.x, points[i - 1].y);
        ctx.lineTo(pt.x, pt.y);
      }
    } else {
      for (const pt of points) {
        ctx.lineTo(pt.x, pt.y);
      }
    }
    ctx.lineTo(width, height - padY);
    ctx.closePath();

    const fillGrad = ctx.createLinearGradient(0, 0, 0, height);
    fillGrad.addColorStop(0, this.hexWithAlpha(lineColor, 0.28));
    fillGrad.addColorStop(1, this.hexWithAlpha(lineColor, 0.02));
    ctx.fillStyle = fillGrad;
    ctx.fill();

    // Top trace
    ctx.beginPath();
    if (this.theme === 'tactile') {
      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else {
          ctx.lineTo(pt.x, points[i - 1].y);
          ctx.lineTo(pt.x, pt.y);
        }
      }
    } else {
      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
    }
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1.75;
    ctx.stroke();

    // Glowing live tip
    const last = points[points.length - 1];
    ctx.beginPath();
    ctx.arc(last.x - 1.5, last.y, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();

    ctx.restore();
  }

  private hexWithAlpha(hex: string, alpha: number): string {
    const clean = hex.replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
}
