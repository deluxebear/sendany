import type { ColorScheme, ThemeStyle } from './theme';

export interface StageNodeAnchor {
  id: string;
  x: number;
  y: number;
  selected: boolean;
  connected: boolean;
  transferring: boolean;
  progress: number;
}

export interface StagePoint {
  x: number;
  y: number;
}

interface BurstEffect {
  x: number;
  y: number;
  startedAt: number;
  duration: number;
  color: string;
  kind: 'join' | 'arrival' | 'echo';
}

interface BeamEffect {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  startedAt: number;
  duration: number;
  color: string;
}

interface CausticMote {
  nx: number;
  ny: number;
  vx: number;
  vy: number;
  r: number;
  alpha: number;
}

export class StageCanvasEngine {
  private readonly ctx: CanvasRenderingContext2D | null;
  private theme: ThemeStyle = 'orbit';
  private scheme: ColorScheme = 'light';
  private width = 0;
  private height = 0;
  private dpr = 1;
  private rafId = 0;
  private lastTimestamp = 0;
  private radarAngle = 0;
  private lastSweepTestAngle = 0;
  private reducedMotion: boolean;

  private selfAnchor: StagePoint = { x: 0, y: 0 };
  private peerAnchors: StageNodeAnchor[] = [];
  private dragPointer: StagePoint | null = null;
  private hoveredPeerId: string | null = null;

  private readonly bursts: BurstEffect[] = [];
  private readonly beams: BeamEffect[] = [];
  private readonly motes: CausticMote[] = [];

  private readonly onVisibilityChange: () => void;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d');
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    for (let i = 0; i < 24; i++) {
      this.motes.push({
        nx: Math.random(),
        ny: Math.random(),
        vx: (Math.random() - 0.5) * 0.014,
        vy: (Math.random() - 0.5) * 0.012,
        r: 1.4 + Math.random() * 2.4,
        alpha: 0.16 + Math.random() * 0.25,
      });
    }

    this.onVisibilityChange = () => {
      if (document.hidden) {
        this.stop();
      } else if (!this.reducedMotion) {
        this.start();
      } else {
        this.renderStatic();
      }
    };
    document.addEventListener('visibilitychange', this.onVisibilityChange);

    if (!this.reducedMotion) {
      this.start();
    }
  }

  destroy(): void {
    this.stop();
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  setAppearance(theme: ThemeStyle, scheme: ColorScheme): void {
    this.theme = theme;
    this.scheme = scheme;
    if (this.reducedMotion) {
      this.renderStatic();
    }
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = width;
    this.height = height;
    this.canvas.width = Math.round(width * this.dpr);
    this.canvas.height = Math.round(height * this.dpr);
    if (this.reducedMotion) {
      this.renderStatic();
    }
  }

  setGeometry(selfAnchor: StagePoint, peers: StageNodeAnchor[]): void {
    this.selfAnchor = selfAnchor;
    this.peerAnchors = peers;
    if (this.reducedMotion) {
      this.renderStatic();
    }
  }

  updateTransferStates(states: Map<string, { transferring: boolean; progress: number }>): void {
    for (const anchor of this.peerAnchors) {
      const st = states.get(anchor.id);
      anchor.transferring = st?.transferring ?? false;
      anchor.progress = st?.progress ?? 0;
    }
    if (this.reducedMotion) {
      this.renderStatic();
    }
  }

  setDragTether(pointer: StagePoint | null, hoveredPeerId: string | null): void {
    this.dragPointer = pointer;
    this.hoveredPeerId = hoveredPeerId;
    if (this.reducedMotion) {
      this.renderStatic();
    }
  }

  emitBurst(x: number, y: number, kind: 'join' | 'arrival'): void {
    if (this.reducedMotion) return;
    this.bursts.push({
      x,
      y,
      startedAt: performance.now(),
      duration: kind === 'arrival' ? 760 : 640,
      color: this.getAccentColor(kind === 'arrival' ? 'mint' : 'accent'),
      kind,
    });
  }

  emitBeam(fromX: number, fromY: number, toX: number, toY: number): void {
    if (this.reducedMotion) return;
    this.beams.push({
      fromX,
      fromY,
      toX,
      toY,
      startedAt: performance.now(),
      duration: 620,
      color: this.getAccentColor('accent'),
    });
  }

  private start(): void {
    if (this.rafId || document.hidden || this.reducedMotion) return;
    this.lastTimestamp = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTimestamp) / 1000));
      this.lastTimestamp = now;
      this.drawFrame(now, dt);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stop(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  private renderStatic(): void {
    this.drawFrame(performance.now(), 0);
  }

  private getAccentColor(kind: 'accent' | 'mint' | 'secondary'): string {
    if (this.theme === 'radar') {
      if (this.scheme === 'dark') {
        return kind === 'mint' ? '#00f59b' : kind === 'secondary' ? '#00d9ff' : '#00f59b';
      }
      return kind === 'mint' ? '#0b7a75' : kind === 'secondary' ? '#2563eb' : '#d84322';
    }
    if (this.theme === 'tactile') {
      return kind === 'mint' ? '#0d8a66' : kind === 'secondary' ? '#2563eb' : '#ff4d00';
    }
    return kind === 'mint'
      ? '#0d8a66'
      : kind === 'secondary'
        ? this.scheme === 'dark'
          ? '#60a5fa'
          : '#2563eb'
        : '#ff5d3a';
  }

  private drawFrame(now: number, dt: number): void {
    const ctx = this.ctx;
    if (!ctx || this.width <= 0 || this.height <= 0) return;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    if (this.theme === 'orbit') {
      this.drawOrbitStage(ctx, now, dt);
    } else if (this.theme === 'tactile') {
      this.drawTactileStage(ctx, now, dt);
    } else {
      this.drawRadarStage(ctx, now, dt);
    }

    // Active transfer beams (continuous photon packets between selfAnchor and transferring peers)
    for (const peer of this.peerAnchors) {
      if (!peer.transferring) continue;
      this.drawContinuousTransferStream(ctx, now, this.selfAnchor, peer);
    }

    // Drag magnetic tether
    if (this.dragPointer) {
      this.drawDragTether(ctx, now, this.dragPointer);
    }

    // One-shot beams
    for (let i = this.beams.length - 1; i >= 0; i--) {
      const b = this.beams[i];
      const p = (now - b.startedAt) / b.duration;
      if (p >= 1) {
        this.beams.splice(i, 1);
        continue;
      }
      this.drawBeamPulse(ctx, b, p);
    }

    // Radial bursts (join / arrival / radar sweep echo)
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const burst = this.bursts[i];
      const p = (now - burst.startedAt) / burst.duration;
      if (p >= 1) {
        this.bursts.splice(i, 1);
        continue;
      }
      const ease = 1 - Math.pow(1 - p, 3);
      const radius = burst.kind === 'echo' ? 18 + ease * 42 : 16 + ease * 68;
      ctx.beginPath();
      ctx.arc(burst.x, burst.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = burst.color;
      ctx.globalAlpha = (1 - p) * (burst.kind === 'echo' ? 0.55 : 0.72);
      ctx.lineWidth = burst.kind === 'arrival' ? 2.6 : 1.8;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }

  private drawOrbitStage(ctx: CanvasRenderingContext2D, now: number, dt: number): void {
    const cx = this.selfAnchor.x || this.width / 2;
    const cy = this.selfAnchor.y || this.height * 0.82;
    const maxR = Math.hypot(this.width * 0.55, this.height * 0.75);

    // Concentric acoustic orbital rings centered on self beacon
    const ringStroke = this.scheme === 'dark' ? 'rgba(148, 184, 255, 0.14)' : 'rgba(37, 99, 235, 0.11)';
    ctx.strokeStyle = ringStroke;
    ctx.lineWidth = 1;
    for (const frac of [0.24, 0.44, 0.66, 0.88]) {
      ctx.beginPath();
      ctx.arc(cx, cy, maxR * frac, Math.PI * 1.02, Math.PI * 1.98);
      ctx.stroke();
    }

    // Expanding sonar waves from self beacon
    if (!this.reducedMotion) {
      for (let i = 0; i < 2; i++) {
        const phase = ((now / 3800) + i * 0.5) % 1;
        const r = 28 + phase * Math.min(this.width, this.height) * 0.55;
        ctx.beginPath();
        ctx.arc(cx, cy, r, Math.PI, Math.PI * 2);
        ctx.strokeStyle = this.scheme === 'dark' ? 'rgba(96, 165, 250, 0.35)' : 'rgba(255, 93, 58, 0.24)';
        ctx.globalAlpha = (1 - phase) * 0.8;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Soft floating caustic motes
    const moteColor = this.scheme === 'dark' ? '#93c5fd' : '#ff7b5c';
    ctx.fillStyle = moteColor;
    for (const m of this.motes) {
      if (dt > 0) {
        m.nx = (m.nx + m.vx * dt + 1) % 1;
        m.ny = (m.ny + m.vy * dt + 1) % 1;
      }
      ctx.globalAlpha = m.alpha;
      ctx.beginPath();
      ctx.arc(m.nx * this.width, m.ny * this.height, m.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Hairline orbital links from self beacon to connected/selected peers
    for (const peer of this.peerAnchors) {
      if (!peer.connected && !peer.selected) continue;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      const midX = (cx + peer.x) / 2;
      const midY = Math.min(cy, peer.y) - 24;
      ctx.quadraticCurveTo(midX, midY, peer.x, peer.y);
      ctx.strokeStyle = peer.selected
        ? this.getAccentColor('accent')
        : this.getAccentColor('mint');
      ctx.globalAlpha = peer.selected ? 0.36 : 0.22;
      ctx.lineWidth = peer.selected ? 1.8 : 1.2;
      ctx.setLineDash([5, 6]);
      if (!this.reducedMotion) {
        ctx.lineDashOffset = -(now / 32);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }
  }

  private drawTactileStage(ctx: CanvasRenderingContext2D, now: number, _dt: number): void {
    // Precision technical rail and live micro-oscilloscope along bottom telemetry strip
    const yBase = this.height - 22;
    const xStart = 20;
    const xEnd = this.width - 20;
    if (xEnd <= xStart + 40) return;

    const gridColor = this.scheme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(23,23,23,0.09)';
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xStart, yBase);
    ctx.lineTo(xEnd, yBase);
    ctx.stroke();

    // Subtle live sine/activity trace when transferring or connected
    const activeCount = this.peerAnchors.filter((p) => p.transferring).length;
    const connectedCount = this.peerAnchors.filter((p) => p.connected).length;
    const amp = activeCount > 0 ? 7 : connectedCount > 0 ? 2.6 : 1;

    ctx.beginPath();
    const steps = 48;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = xStart + (xEnd - xStart) * t;
      const env = Math.sin(t * Math.PI);
      const wave =
        Math.sin(t * 16 - now * 0.006) * Math.cos(t * 5 + now * 0.002) * amp * env;
      const y = yBase + wave;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = activeCount > 0 ? this.getAccentColor('accent') : this.getAccentColor('mint');
    ctx.globalAlpha = activeCount > 0 ? 0.65 : 0.35;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  private drawRadarStage(ctx: CanvasRenderingContext2D, now: number, dt: number): void {
    const cx = this.selfAnchor.x || this.width / 2;
    const cy = this.selfAnchor.y || this.height / 2;
    const maxR = Math.min(this.width, this.height) * 0.44;
    if (maxR <= 24) return;

    const ringStroke =
      this.scheme === 'dark' ? 'rgba(0, 245, 155, 0.16)' : 'rgba(11, 122, 117, 0.18)';
    const crossStroke =
      this.scheme === 'dark' ? 'rgba(0, 217, 255, 0.1)' : 'rgba(11, 122, 117, 0.11)';

    // Crosshairs
    ctx.strokeStyle = crossStroke;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - maxR * 1.06, cy);
    ctx.lineTo(cx + maxR * 1.06, cy);
    ctx.moveTo(cx, cy - maxR * 1.06);
    ctx.lineTo(cx, cy + maxR * 1.06);
    ctx.stroke();

    // Polar rings
    ctx.strokeStyle = ringStroke;
    for (const frac of [0.34, 0.68, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, maxR * frac, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Perimeter degree ticks
    for (let deg = 0; deg < 360; deg += 15) {
      const rad = (deg * Math.PI) / 180;
      const inner = deg % 45 === 0 ? maxR * 0.94 : maxR * 0.97;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rad) * inner, cy + Math.sin(rad) * inner);
      ctx.lineTo(cx + Math.cos(rad) * maxR, cy + Math.sin(rad) * maxR);
      ctx.stroke();
    }

    // Rotating sonar sweep wedge
    if (!this.reducedMotion) {
      const prevAngle = this.lastSweepTestAngle;
      this.radarAngle = (this.radarAngle + dt * 0.9) % (Math.PI * 2);
      this.lastSweepTestAngle = this.radarAngle;

      // Trigger echo pulse when radar sweep passes a peer
      for (const peer of this.peerAnchors) {
        const ang = (Math.atan2(peer.y - cy, peer.x - cx) + Math.PI * 2) % (Math.PI * 2);
        const crossed =
          prevAngle <= this.radarAngle
            ? ang >= prevAngle && ang < this.radarAngle
            : ang >= prevAngle || ang < this.radarAngle;
        if (crossed) {
          this.bursts.push({
            x: peer.x,
            y: peer.y,
            startedAt: now,
            duration: 900,
            color: this.getAccentColor('secondary'),
            kind: 'echo',
          });
        }
      }

      const sweepSpan = 0.65;
      const grad = ctx.createConicGradient(this.radarAngle - sweepSpan, cx, cy);
      const baseRgb = this.scheme === 'dark' ? '0, 245, 155' : '11, 122, 117';
      grad.addColorStop(0, `rgba(${baseRgb}, 0)`);
      grad.addColorStop(0.08, `rgba(${baseRgb}, 0.16)`);
      grad.addColorStop(0.11, `rgba(${baseRgb}, 0.28)`);
      grad.addColorStop(0.115, `rgba(${baseRgb}, 0)`);
      grad.addColorStop(1, `rgba(${baseRgb}, 0)`);

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, maxR, this.radarAngle - sweepSpan, this.radarAngle);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Leading edge beam
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(this.radarAngle) * maxR, cy + Math.sin(this.radarAngle) * maxR);
      ctx.strokeStyle = this.getAccentColor('mint');
      ctx.globalAlpha = 0.6;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Telemetry lines to connected/selected peers
    for (const peer of this.peerAnchors) {
      if (!peer.connected && !peer.selected) continue;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(peer.x, peer.y);
      ctx.strokeStyle = peer.selected
        ? this.getAccentColor('secondary')
        : this.getAccentColor('mint');
      ctx.globalAlpha = peer.selected ? 0.55 : 0.28;
      ctx.lineWidth = peer.selected ? 1.8 : 1.1;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  private drawContinuousTransferStream(
    ctx: CanvasRenderingContext2D,
    now: number,
    from: StagePoint,
    to: StageNodeAnchor,
  ): void {
    const color = this.getAccentColor('accent');
    const cpx = (from.x + to.x) / 2;
    const cpy = this.theme === 'tactile' ? Math.max(from.y, to.y) + 28 : Math.min(from.y, to.y) - 36;

    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.quadraticCurveTo(cpx, cpy, to.x, to.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 2.2;
    ctx.stroke();

    if (this.reducedMotion) {
      ctx.globalAlpha = 1;
      return;
    }

    // 4 photon packets streaming from self toward active peer
    for (let i = 0; i < 4; i++) {
      const t = ((now / 900) + i * 0.25) % 1;
      const omt = 1 - t;
      const px = omt * omt * from.x + 2 * omt * t * cpx + t * t * to.x;
      const py = omt * omt * from.y + 2 * omt * t * cpy + t * t * to.y;

      ctx.beginPath();
      ctx.arc(px, py, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.globalAlpha = Math.sin(t * Math.PI) * 0.95;
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  private drawDragTether(
    ctx: CanvasRenderingContext2D,
    now: number,
    pointer: StagePoint,
  ): void {
    const target =
      (this.hoveredPeerId
        ? this.peerAnchors.find((p) => p.id === this.hoveredPeerId)
        : undefined) ?? this.findNearestPeer(pointer);
    if (!target) return;

    const color = this.getAccentColor('accent');
    const cpx = (pointer.x + target.x) / 2;
    const cpy = Math.min(pointer.y, target.y) - 28;

    ctx.beginPath();
    ctx.moveTo(pointer.x, pointer.y);
    ctx.quadraticCurveTo(cpx, cpy, target.x, target.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = this.hoveredPeerId ? 0.85 : 0.45;
    ctx.lineWidth = this.hoveredPeerId ? 2.5 : 1.6;
    ctx.setLineDash([7, 5]);
    if (!this.reducedMotion) {
      ctx.lineDashOffset = -(now / 22);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  private drawBeamPulse(ctx: CanvasRenderingContext2D, b: BeamEffect, progress: number): void {
    const ease = 1 - Math.pow(1 - progress, 3);
    const cpx = (b.fromX + b.toX) / 2;
    const cpy = Math.min(b.fromY, b.toY) - 48;

    const omt = 1 - ease;
    const px = omt * omt * b.fromX + 2 * omt * ease * cpx + ease * ease * b.toX;
    const py = omt * omt * b.fromY + 2 * omt * ease * cpy + ease * ease * b.toY;

    ctx.beginPath();
    ctx.moveTo(b.fromX, b.fromY);
    ctx.quadraticCurveTo(cpx, cpy, b.toX, b.toY);
    ctx.strokeStyle = b.color;
    ctx.globalAlpha = (1 - progress) * 0.45;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(px, py, 5.2 * (1 - progress * 0.35), 0, Math.PI * 2);
    ctx.fillStyle = b.color;
    ctx.globalAlpha = 1 - progress * 0.5;
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  private findNearestPeer(point: StagePoint): StageNodeAnchor | undefined {
    let best: StageNodeAnchor | undefined;
    let bestDist = Infinity;
    for (const p of this.peerAnchors) {
      const d = Math.hypot(p.x - point.x, p.y - point.y);
      if (d < bestDist) {
        bestDist = d;
        best = p;
      }
    }
    return best;
  }
}
