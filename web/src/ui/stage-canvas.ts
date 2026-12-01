import type { TransportMode } from '../transfer/protocol';
import type { ColorScheme } from './theme';

export interface PeerTransferVisualState {
  transferring: boolean;
  progress: number;
  speedBps: number;
  direction: 'send' | 'receive';
  transportMode: TransportMode;
  isFolder: boolean;
}

export interface StageNodeAnchor {
  id: string;
  x: number;
  y: number;
  selected: boolean;
  connected: boolean;
  transferring: boolean;
  progress: number;
  speedBps: number;
  direction: 'send' | 'receive';
  transportMode: TransportMode;
  isFolder: boolean;
}

export interface StagePoint {
  x: number;
  y: number;
}

export interface RelayAnchor extends StagePoint {
  visible: boolean;
  active: boolean;
  speedBps: number;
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

interface PeerStreamAnimState {
  phase: number;
  smoothedSpeedBps: number;
}

interface StarParticle {
  x: number;
  y: number;
  z: number;
  size: number;
}

interface FloatingPopup {
  x: number;
  y: number;
  text: string;
  color: string;
  startedAt: number;
  duration: number;
}

export class StageCanvasEngine {
  private readonly ctx: CanvasRenderingContext2D | null;
  private scheme: ColorScheme = 'dark';
  private width = 0;
  private height = 0;
  private dpr = 1;
  private rafId = 0;
  private lastTimestamp = 0;
  private reducedMotion: boolean;

  private selfAnchor: StagePoint = { x: 0, y: 0 };
  private relayAnchor: RelayAnchor | null = null;
  private transportMode: TransportMode = 'lan-stream';
  private peerAnchors: StageNodeAnchor[] = [];
  private dragPointer: StagePoint | null = null;
  private hoveredPeerId: string | null = null;

  private readonly bursts: BurstEffect[] = [];
  private readonly beams: BeamEffect[] = [];
  private readonly stars: StarParticle[] = [];
  private readonly floatingTexts: FloatingPopup[] = [];
  private readonly peerAnim = new Map<string, PeerStreamAnimState>();
  private gridScrollOffset = 0;

  private readonly onVisibilityChange: () => void;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d');
    this.reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    for (let i = 0; i < 48; i++) {
      this.stars.push({
        x: Math.random(),
        y: Math.random(),
        z: 0.35 + Math.random() * 0.9,
        size: 1 + Math.random() * 1.6,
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

  setAppearance(scheme: ColorScheme): void {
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

  setGeometry(
    selfAnchor: StagePoint,
    peers: StageNodeAnchor[],
    relayAnchor: RelayAnchor | null = null,
    transportMode: TransportMode = 'lan-stream',
  ): void {
    this.selfAnchor = selfAnchor;
    this.peerAnchors = peers;
    this.relayAnchor = relayAnchor;
    this.transportMode = transportMode;
    if (this.reducedMotion) {
      this.renderStatic();
    }
  }

  updateTransferStates(states: Map<string, PeerTransferVisualState>, relaySpeedBps = 0): void {
    let anyActiveRelay = false;
    for (const anchor of this.peerAnchors) {
      const st = states.get(anchor.id);
      anchor.transferring = st?.transferring ?? false;
      anchor.progress = st?.progress ?? 0;
      anchor.speedBps = st?.speedBps ?? 0;
      anchor.direction = st?.direction ?? 'send';
      anchor.transportMode = st?.transportMode ?? this.transportMode;
      anchor.isFolder = st?.isFolder ?? false;
      if (anchor.transferring && anchor.transportMode === 'lan-stream') {
        anyActiveRelay = true;
      }
    }
    if (this.relayAnchor) {
      this.relayAnchor.active = anyActiveRelay;
      this.relayAnchor.speedBps = relaySpeedBps;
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

  emitBeam(fromX: number, fromY: number, toX: number, toY: number, delayMs = 0): void {
    if (this.reducedMotion) return;
    this.beams.push({
      fromX,
      fromY,
      toX,
      toY,
      startedAt: performance.now() + delayMs,
      duration: 580,
      color: this.getAccentColor('accent'),
    });
  }

  emitFloatingText(
    x: number,
    y: number,
    text: string,
    colorKind: 'accent' | 'mint' | 'gold' = 'gold',
  ): void {
    if (this.reducedMotion) return;
    const color =
      colorKind === 'gold'
        ? this.scheme === 'dark'
          ? '#ffd166'
          : '#d97706'
        : this.getAccentColor(colorKind);
    const overlapOffset = this.floatingTexts.filter((f) => Math.abs(f.x - x) < 70).length * 20;
    this.floatingTexts.push({
      x,
      y: y - overlapOffset,
      text,
      color,
      startedAt: performance.now(),
      duration: 1550,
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
    if (this.scheme === 'dark') {
      return kind === 'mint' ? '#39ff88' : kind === 'secondary' ? '#00e5ff' : '#ff3e9d';
    }
    return kind === 'mint' ? '#059669' : kind === 'secondary' ? '#2563eb' : '#ff3b6b';
  }

  private computeSpeedNorm(speedBps: number): number {
    if (!Number.isFinite(speedBps) || speedBps <= 0) return 0;
    const mbps = speedBps / (1024 * 1024);
    const val = Math.log10(1 + mbps * 0.9) / Math.log10(1 + 120 * 0.9);
    return Math.max(0, Math.min(1, val));
  }

  private drawFrame(now: number, dt: number): void {
    const ctx = this.ctx;
    if (!ctx || this.width <= 0 || this.height <= 0) return;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    this.drawArcadeStage(ctx, now, dt);

    // Active transfer streams (speed-responsive file packet icons + slipstream trails)
    for (const peer of this.peerAnchors) {
      if (!peer.transferring) {
        const anim = this.peerAnim.get(peer.id);
        if (anim) anim.smoothedSpeedBps = 0;
        continue;
      }
      this.drawContinuousTransferStream(ctx, now, dt, peer);
    }

    // Breathing relay server halo ring when active
    if (this.relayAnchor?.visible && this.relayAnchor.active && !this.reducedMotion) {
      const speedNorm = this.computeSpeedNorm(this.relayAnchor.speedBps);
      const pulsePeriod = Math.max(420, 1250 - speedNorm * 720);
      const p = (now % pulsePeriod) / pulsePeriod;
      const rx = 56 + p * (20 + speedNorm * 16);
      const ry = 24 + p * (10 + speedNorm * 8);
      ctx.beginPath();
      ctx.ellipse(this.relayAnchor.x, this.relayAnchor.y, rx, ry, 0, 0, Math.PI * 2);
      ctx.strokeStyle = this.getAccentColor('mint');
      ctx.globalAlpha = (1 - p) * (0.42 + speedNorm * 0.3);
      ctx.lineWidth = 1.6 + speedNorm * 1.2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Drag magnetic tether
    if (this.dragPointer) {
      this.drawDragTether(ctx, now, this.dragPointer);
    }

    // One-shot beams
    for (let i = this.beams.length - 1; i >= 0; i--) {
      const b = this.beams[i];
      if (now < b.startedAt) continue;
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
      ctx.moveTo(burst.x, burst.y - radius);
      ctx.lineTo(burst.x + radius, burst.y);
      ctx.lineTo(burst.x, burst.y + radius);
      ctx.lineTo(burst.x - radius, burst.y);
      ctx.closePath();
      ctx.strokeStyle = burst.color;
      ctx.globalAlpha = (1 - p) * (burst.kind === 'echo' ? 0.55 : 0.72);
      ctx.lineWidth = burst.kind === 'arrival' ? 2.6 : 1.8;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Floating retro XP / Score popups
    for (let i = this.floatingTexts.length - 1; i >= 0; i--) {
      const pop = this.floatingTexts[i];
      const p = (now - pop.startedAt) / pop.duration;
      if (p >= 1) {
        this.floatingTexts.splice(i, 1);
        continue;
      }
      const ease = 1 - Math.pow(1 - p, 2);
      const y = pop.y - 16 - ease * 44;
      const alpha = p < 0.15 ? p / 0.15 : 1 - (p - 0.15) / 0.85;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      ctx.font = '800 13px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = this.scheme === 'dark' ? '#09061a' : '#ffffff';
      ctx.strokeText(pop.text, pop.x, y);
      ctx.fillStyle = pop.color;
      ctx.fillText(pop.text, pop.x, y);
      ctx.restore();
    }

    ctx.restore();
  }

  private drawIdleDashedCurve(
    ctx: CanvasRenderingContext2D,
    from: StagePoint,
    to: StagePoint,
    curveBias: number,
    color: string,
    alpha: number,
    lineWidth: number,
    now: number,
  ): void {
    const midX = (from.x + to.x) / 2;
    const midY = (from.y + to.y) / 2 + curveBias;
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.quadraticCurveTo(midX, midY, to.x, to.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = lineWidth;
    ctx.setLineDash([5, 6]);
    if (!this.reducedMotion) {
      ctx.lineDashOffset = -(now / 34);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  private drawArcadeStage(ctx: CanvasRenderingContext2D, now: number, dt: number): void {
    let maxSpeed = 0;
    for (const p of this.peerAnchors) {
      if (p.transferring) {
        maxSpeed = Math.max(maxSpeed, p.speedBps);
      }
    }
    const speedNorm = this.computeSpeedNorm(maxSpeed);
    const warpPxPerSec = 18 + speedNorm * 260;

    // 1. Warp Starfield (streams slowly when idle, stretches into hyperspace streaks during transfer)
    const starColor = this.scheme === 'dark' ? '#e2e8ff' : '#312e81';
    ctx.strokeStyle = starColor;
    ctx.fillStyle = starColor;
    for (const st of this.stars) {
      if (!this.reducedMotion && dt > 0) {
        st.y = (st.y + (warpPxPerSec * st.z * dt) / Math.max(240, this.height)) % 1;
      }
      const x = st.x * this.width;
      const y = st.y * this.height;
      const streak = speedNorm > 0.08 ? (3 + speedNorm * 24) * st.z : 0;
      ctx.globalAlpha = this.scheme === 'dark' ? 0.25 + st.z * 0.45 : 0.14 + st.z * 0.22;
      if (streak > 1) {
        ctx.lineWidth = st.size;
        ctx.beginPath();
        ctx.moveTo(x, y - streak);
        ctx.lineTo(x, y);
        ctx.stroke();
      } else {
        ctx.fillRect(x - st.size * 0.5, y - st.size * 0.5, st.size, st.size);
      }
    }
    ctx.globalAlpha = 1;

    // 2. Retro Arcade Synthwave Horizon Grid (bottom 34% of stage)
    const horizonY = this.height * 0.66;
    const gridH = this.height - horizonY;
    if (gridH > 24) {
      const gridColor = this.scheme === 'dark' ? 'rgba(0, 229, 255, 0.18)' : 'rgba(37, 99, 235, 0.14)';
      const vanishX = this.width / 2;
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;

      // Radiating perspective verticals
      for (let i = -6; i <= 6; i++) {
        ctx.beginPath();
        ctx.moveTo(vanishX + i * 28, horizonY);
        ctx.lineTo(vanishX + i * Math.max(90, this.width * 0.16), this.height);
        ctx.stroke();
      }

      // Scrolling perspective horizontal scanlines
      if (!this.reducedMotion && dt > 0) {
        this.gridScrollOffset = (this.gridScrollOffset + dt * (0.35 + speedNorm * 1.45)) % 1;
      }
      const rows = 6;
      for (let r = 0; r < rows; r++) {
        const linear = (r + this.gridScrollOffset) / rows;
        const persp = linear * linear;
        const y = horizonY + persp * gridH;
        ctx.globalAlpha = 0.25 + linear * 0.55;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(this.width, y);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // 3. Arcade Warp Conduits connecting Base <-> Warp Gate <-> Targets
    const cx = this.selfAnchor.x || this.width / 2;
    const cy = this.selfAnchor.y || this.height * 0.84;
    const relay = this.relayAnchor?.visible ? this.relayAnchor : null;

    if (relay && this.peerAnchors.length > 0) {
      const anySelected = this.peerAnchors.some((p) => p.selected);
      this.drawIdleDashedCurve(
        ctx,
        { x: cx, y: cy },
        relay,
        0,
        this.getAccentColor('secondary'),
        anySelected ? 0.55 : 0.34,
        anySelected ? 2.2 : 1.6,
        now * 1.4,
      );
    }

    for (const peer of this.peerAnchors) {
      if (!peer.connected && !peer.selected && !relay) continue;
      if (peer.transferring) continue;
      const origin = relay ?? { x: cx, y: cy };
      const curveBias = Math.abs(peer.x - origin.x) < 12 ? 0 : -16;
      this.drawIdleDashedCurve(
        ctx,
        origin,
        peer,
        curveBias,
        peer.selected ? this.getAccentColor('accent') : this.getAccentColor('secondary'),
        peer.selected ? 0.58 : peer.connected ? 0.34 : 0.2,
        peer.selected ? 2.1 : 1.4,
        now * 1.4,
      );
    }
  }

  private drawContinuousTransferStream(
    ctx: CanvasRenderingContext2D,
    _now: number,
    dt: number,
    peer: StageNodeAnchor,
  ): void {
    let anim = this.peerAnim.get(peer.id);
    if (!anim) {
      anim = { phase: 0, smoothedSpeedBps: peer.speedBps };
      this.peerAnim.set(peer.id, anim);
    }

    // Exponentially smooth speed so acceleration/deceleration feels liquid without jitter
    const alphaSmooth = dt > 0 ? 1 - Math.exp(-dt * 5.5) : 1;
    anim.smoothedSpeedBps += (peer.speedBps - anim.smoothedSpeedBps) * alphaSmooth;

    const speedNorm = this.computeSpeedNorm(anim.smoothedSpeedBps);
    const cyclesPerSec = 0.42 + speedNorm * 1.95;
    if (!this.reducedMotion && dt > 0) {
      anim.phase = (anim.phase + dt * cyclesPerSec) % 1;
    }

    const packetCount = Math.max(2, Math.round(2 + speedNorm * 5));
    const color = this.getAccentColor(peer.direction === 'receive' ? 'mint' : 'accent');
    const sourcePoint = peer.direction === 'receive' ? peer : this.selfAnchor;
    const destPoint = peer.direction === 'receive' ? this.selfAnchor : peer;
    const relay = peer.transportMode === 'lan-stream' && this.relayAnchor?.visible ? this.relayAnchor : null;

    if (relay) {
      const bias1 = Math.abs(sourcePoint.x - relay.x) < 12 ? 0 : -14;
      const bias2 = Math.abs(relay.x - destPoint.x) < 12 ? 0 : -18;
      this.drawStreamSegment(
        ctx,
        sourcePoint,
        relay,
        bias1,
        color,
        anim.phase,
        Math.max(2, Math.round(packetCount * 0.7)),
        speedNorm,
        peer.isFolder,
      );
      this.drawStreamSegment(
        ctx,
        relay,
        destPoint,
        bias2,
        color,
        (anim.phase + 0.35) % 1,
        Math.max(2, Math.round(packetCount * 0.7)),
        speedNorm,
        peer.isFolder,
      );
    } else {
      const curveBias = Math.abs(sourcePoint.x - destPoint.x) < 12 ? 0 : -32;
      this.drawStreamSegment(
        ctx,
        sourcePoint,
        destPoint,
        curveBias,
        color,
        anim.phase,
        packetCount,
        speedNorm,
        peer.isFolder,
      );
    }
  }

  private drawStreamSegment(
    ctx: CanvasRenderingContext2D,
    from: StagePoint,
    to: StagePoint,
    curveBias: number,
    color: string,
    phase: number,
    packetCount: number,
    speedNorm: number,
    isFolder: boolean,
  ): void {
    const cpx = (from.x + to.x) / 2;
    const cpy = (from.y + to.y) / 2 + curveBias;

    // Outer ambient glow + crisp inner conduit scaled by throughput
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.quadraticCurveTo(cpx, cpy, to.x, to.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.16 + speedNorm * 0.22;
    ctx.lineWidth = 4.5 + speedNorm * 4.5;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.quadraticCurveTo(cpx, cpy, to.x, to.y);
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.48 + speedNorm * 0.38;
    ctx.lineWidth = 1.6 + speedNorm * 1.4;
    ctx.stroke();

    if (this.reducedMotion) {
      ctx.globalAlpha = 1;
      return;
    }

    const trailSpan = 0.06 + speedNorm * 0.14;
    const trailSteps = 5;

    for (let i = 0; i < packetCount; i++) {
      const t = (phase + i / packetCount) % 1;
      const fadeEnvelope = Math.min(1, Math.sin(t * Math.PI) * 1.35);
      if (fadeEnvelope <= 0.02) continue;

      // Velocity-scaled slipstream tail trailing behind each file packet
      for (let s = trailSteps; s >= 1; s--) {
        const tTrail = Math.max(0, t - (trailSpan * s) / trailSteps);
        const tNext = Math.max(0, t - (trailSpan * (s - 1)) / trailSteps);
        if (tNext <= tTrail) continue;
        const p0 = evalQuadBezier(from, cpx, cpy, to, tTrail);
        const p1 = evalQuadBezier(from, cpx, cpy, to, tNext);
        const segWeight = 1 - s / (trailSteps + 1);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.strokeStyle = color;
        ctx.globalAlpha = fadeEnvelope * segWeight * (0.45 + speedNorm * 0.45);
        ctx.lineWidth = 2.2 + segWeight * (2.5 + speedNorm * 2.5);
        ctx.lineCap = 'round';
        ctx.stroke();
      }

      // Oriented arcade cargo-rocket riding the packet front
      const pos = evalQuadBezier(from, cpx, cpy, to, t);
      const dx = 2 * (1 - t) * (cpx - from.x) + 2 * t * (to.x - cpx);
      const dy = 2 * (1 - t) * (cpy - from.y) + 2 * t * (to.y - cpy);
      const heading = Math.atan2(dy, dx);
      const scale = 0.94 + speedNorm * 0.28;
      this.drawArcadeCargoPacket(ctx, pos.x, pos.y, heading, color, isFolder, fadeEnvelope, scale, speedNorm);
    }

    ctx.globalAlpha = 1;
  }

  private drawArcadeCargoPacket(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    headingRad: number,
    color: string,
    isFolder: boolean,
    alpha: number,
    scale: number,
    speedNorm: number,
  ): void {
    const fillSurface = this.scheme === 'dark' ? '#161336' : '#fffdf7';
    const gold = this.scheme === 'dark' ? '#ffd166' : '#d97706';
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(headingRad);
    ctx.scale(scale, scale);
    ctx.globalAlpha = alpha;

    // Velocity-scaled rocket thruster flame behind capsule
    const flameLen = 7 + speedNorm * 11 + Math.sin(performance.now() * 0.04) * 2;
    ctx.beginPath();
    ctx.moveTo(-6, -3.4);
    ctx.lineTo(-6 - flameLen, 0);
    ctx.lineTo(-6, 3.4);
    ctx.closePath();
    ctx.fillStyle = speedNorm > 0.5 ? '#ffd166' : '#00e5ff';
    ctx.fill();

    // Cargo capsule nose + chassis pointing +X along curve
    ctx.fillStyle = fillSurface;
    ctx.strokeStyle = isFolder ? gold : color;
    ctx.lineWidth = 1.9;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(9, 0);
    ctx.lineTo(3, -5.8);
    ctx.lineTo(-6.5, -5.8);
    ctx.lineTo(-6.5, 5.8);
    ctx.lineTo(3, 5.8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Glowing cargo core pixel inside crate
    ctx.fillStyle = isFolder ? gold : color;
    ctx.fillRect(-3.2, -2.5, 4.5, 5);

    ctx.restore();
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
    const cpy = (b.fromY + b.toY) / 2 - 28;
    const pos = evalQuadBezier({ x: b.fromX, y: b.fromY }, cpx, cpy, { x: b.toX, y: b.toY }, ease);

    ctx.beginPath();
    ctx.moveTo(b.fromX, b.fromY);
    ctx.quadraticCurveTo(cpx, cpy, b.toX, b.toY);
    ctx.strokeStyle = b.color;
    ctx.globalAlpha = (1 - progress) * 0.45;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(pos.x, pos.y, 5.2 * (1 - progress * 0.35), 0, Math.PI * 2);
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

function evalQuadBezier(
  from: StagePoint,
  cpx: number,
  cpy: number,
  to: StagePoint,
  t: number,
): StagePoint {
  const omt = 1 - t;
  return {
    x: omt * omt * from.x + 2 * omt * t * cpx + t * t * to.x,
    y: omt * omt * from.y + 2 * omt * t * cpy + t * t * to.y,
  };
}
