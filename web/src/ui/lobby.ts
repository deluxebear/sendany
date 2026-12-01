import type { PeerConnectionSnapshot } from '../net/rtc';
import { DEVICE_TYPE_LABELS, type DeviceType, type PeerInfo } from '../net/signaling';
import { collectFromDataTransfer, type CollectedSelection } from '../transfer/folder-reader';
import { formatBytes, type TransferProgressSnapshot, type TransportMode } from '../transfer/protocol';
import { getSpeedGrade, type ArcadeStatsSnapshot } from './arcade-stats';
import { pickAvatarPalette, renderDeviceMascotSvg, renderRelayServerSvg } from './icons';
import { StageCanvasEngine, type PeerTransferVisualState, type RelayAnchor } from './stage-canvas';
import type { ColorScheme, ThemeStyle } from './theme';

export interface LobbyCallbacks {
  onSelectPeer: (peerId: string) => void;
  onDropFilesOnPeer: (peerId: string, selection: CollectedSelection, targetEl: HTMLElement) => void;
  onOpenRoomQr: () => void;
  onLeaveRoom: () => void;
  onClickSelf: () => void;
  onClickRelayHub?: () => void;
  onHoverPeer?: (peerId: string) => void;
  onCancelArmedClipboard?: () => void;
}

export class LobbyView {
  private peers: PeerInfo[] = [];
  private selectedPeerId: string | null = null;
  private currentRoom = 'lobby';
  private knownPeerIds = new Set<string>();
  private readonly rtcSnapshots = new Map<string, PeerConnectionSnapshot>();
  private transfers: TransferProgressSnapshot[] = [];

  private selfName = '本机设备';
  private selfStatus = 'connecting';
  private transportMode: TransportMode = 'lan-stream';
  private theme: ThemeStyle = 'orbit';
  private arcadeStats: ArcadeStatsSnapshot | null = null;

  private stageEl!: HTMLElement;
  private hudHeaderEl!: HTMLElement;
  private roomBannerSlot!: HTMLElement;
  private nodesLayerEl!: HTMLElement;
  private emptySlotEl!: HTMLElement;
  private armedSlotEl!: HTMLElement;
  private footerTipEl!: HTMLElement;
  private patchSvgEl!: SVGSVGElement;
  private stageCanvas!: StageCanvasEngine;
  private resizeObserver: ResizeObserver | null = null;
  private settleTimers: number[] = [];
  private hoveredPeerId: string | null = null;
  private armedPreviewUrl: string | null = null;
  private dragDepth = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: LobbyCallbacks,
  ) {
    this.mountShell();
  }

  setAppearance(theme: ThemeStyle, scheme: ColorScheme): void {
    this.theme = theme;
    this.stageCanvas.setAppearance(theme, scheme);
    this.renderRoomAndHeader();
    this.renderFooterTip();
    this.updatePeerTransferRings();
    this.updateSpatialLayout();
  }

  setArcadeStats(stats: ArcadeStatsSnapshot): void {
    this.arcadeStats = stats;
    if (this.theme === 'arcade') {
      this.renderRoomAndHeader();
    }
  }

  setTransportMode(mode: TransportMode): void {
    if (this.transportMode === mode) return;
    this.transportMode = mode;
    this.renderRoomAndHeader();
    this.renderFooterTip();
    this.syncRelayVisibility();
    this.updatePeerTransferRings();
    this.updateSpatialLayout();
  }

  setSelfInfo(name: string, _deviceType: DeviceType, status: string): void {
    this.selfName = name;
    this.selfStatus = status;
    this.renderSelfBeacon();
  }

  setRoom(room: string): void {
    this.currentRoom = room || 'lobby';
    this.renderRoomAndHeader();
    this.renderPeers();
  }

  setPeers(peers: PeerInfo[]): void {
    this.peers = peers;
    this.renderRoomAndHeader();
    this.renderPeers();
  }

  setSelectedPeer(peerId: string | null): void {
    this.selectedPeerId = peerId;
    for (const card of this.nodesLayerEl.querySelectorAll<HTMLButtonElement>('.peer-card')) {
      const id = card.dataset.peerId;
      card.setAttribute('aria-pressed', id === peerId ? 'true' : 'false');
    }
    this.syncGeometryToCanvasAndSvg();
  }

  setRtcSnapshot(snap: PeerConnectionSnapshot): void {
    this.rtcSnapshots.set(snap.peerId, snap);
    this.updatePeerCardStatus(snap.peerId);
    this.syncGeometryToCanvasAndSvg();
  }

  setTransfers(transfers: TransferProgressSnapshot[]): void {
    this.transfers = transfers;
    this.syncRelayVisibility();
    const activeChanged = this.updatePeerTransferRings();
    if (activeChanged) {
      this.renderFooterTip();
      if (this.theme === 'tactile') {
        this.syncGeometryToCanvasAndSvg();
      }
    }
  }

  getPeerCardElement(peerId: string): HTMLElement | null {
    return this.nodesLayerEl.querySelector<HTMLElement>(`.peer-card[data-peer-id="${CSS.escape(peerId)}"]`);
  }

  getHoveredOrFocusedPeerId(): string | null {
    const hovered = this.nodesLayerEl.querySelector<HTMLElement>('.peer-card:hover');
    if (hovered?.dataset.peerId && this.peers.some((p) => p.id === hovered.dataset.peerId)) {
      return hovered.dataset.peerId;
    }
    const focused = document.activeElement?.closest<HTMLElement>('.peer-card[data-peer-id]');
    const focusedId = focused?.dataset.peerId ?? null;
    if (focusedId && this.peers.some((p) => p.id === focusedId)) {
      return focusedId;
    }
    return null;
  }

  setArmedClipboard(selection: CollectedSelection | null): void {
    if (this.armedPreviewUrl) {
      URL.revokeObjectURL(this.armedPreviewUrl);
      this.armedPreviewUrl = null;
    }

    if (!selection || selection.files.length === 0) {
      delete this.stageEl.dataset.pasteArmed;
      this.armedSlotEl.hidden = true;
      this.armedSlotEl.innerHTML = '';
      return;
    }

    this.stageEl.dataset.pasteArmed = 'true';
    const first = selection.files[0];
    const totalBytes = selection.files.reduce((sum, f) => sum + f.size, 0);
    const title =
      selection.files.length === 1
        ? first.name
        : `${first.name} 等 ${selection.files.length} 个文件`;

    if (first.mime.startsWith('image/')) {
      this.armedPreviewUrl = URL.createObjectURL(first.file);
    }

    const thumb = this.armedPreviewUrl
      ? `<img class="armed-thumb" src="${this.armedPreviewUrl}" alt="" />`
      : `<span class="armed-badge" aria-hidden="true">📋</span>`;

    this.armedSlotEl.hidden = false;
    this.armedSlotEl.innerHTML = `
      <div class="clipboard-armed-banner" role="status">
        ${thumb}
        <div class="armed-meta">
          <div class="armed-title">已读取剪贴板：${escapeHtml(title)}</div>
          <div class="panel-subtitle tabular">${formatBytes(totalBytes)} · 点击任意对方终端立即发送</div>
        </div>
        <button type="button" class="btn btn-ghost" id="btn-cancel-armed-paste">取消</button>
      </div>
    `;

    this.armedSlotEl.querySelector('#btn-cancel-armed-paste')?.addEventListener('click', () => {
      this.callbacks.onCancelArmedClipboard?.();
    });
  }

  emitBeamToPeer(peerId: string, fromEl?: HTMLElement | null): void {
    const stageRect = this.stageEl.getBoundingClientRect();
    const peerEl = this.getPeerCardElement(peerId);
    if (!peerEl || stageRect.width === 0) return;

    const peerRect = peerEl.getBoundingClientRect();
    const toX = peerRect.left - stageRect.left + peerRect.width / 2;
    const toY = peerRect.top - stageRect.top + peerRect.height / 2;

    const originEl = fromEl || this.nodesLayerEl.querySelector<HTMLElement>('.self-beacon');
    let fromX = stageRect.width / 2;
    let fromY = stageRect.height * 0.82;
    if (originEl) {
      const r = originEl.getBoundingClientRect();
      if (r.width > 0) {
        fromX = r.left - stageRect.left + r.width / 2;
        fromY = r.top - stageRect.top + r.height / 2;
      }
    }

    const relayEl = this.nodesLayerEl.querySelector<HTMLElement>('.relay-hub-node');
    const relayRect = this.shouldShowRelayHub() && relayEl ? relayEl.getBoundingClientRect() : null;
    if (relayRect && relayRect.width > 0) {
      const rx = relayRect.left - stageRect.left + relayRect.width / 2;
      const ry = relayRect.top - stageRect.top + relayRect.height / 2;
      this.stageCanvas.emitBeam(fromX, fromY, rx, ry, 0);
      this.stageCanvas.emitBeam(rx, ry, toX, toY, 160);
      return;
    }

    this.stageCanvas.emitBeam(fromX, fromY, toX, toY);
  }

  emitArrival(peerId: string, rewardText?: string): void {
    const stageRect = this.stageEl.getBoundingClientRect();
    const peerEl = this.getPeerCardElement(peerId);
    if (!peerEl || stageRect.width === 0) return;
    const r = peerEl.getBoundingClientRect();
    const cx = r.left - stageRect.left + r.width / 2;
    const cy = r.top - stageRect.top + r.height / 2;
    this.stageCanvas.emitBurst(cx, cy, 'arrival');
    if (this.theme === 'arcade') {
      this.stageCanvas.emitFloatingText(
        cx,
        r.top - stageRect.top + 8,
        rewardText || '★ MISSION CLEAR!',
        'gold',
      );
    }
  }

  private shouldShowRelayHub(): boolean {
    if (this.transportMode === 'lan-stream') return true;
    return this.transfers.some(
      (t) =>
        (t.status === 'transferring' || t.status === 'verifying') &&
        t.transportMode === 'lan-stream',
    );
  }

  private mountShell(): void {
    this.container.innerHTML = `
      <div class="radar-stage" id="radar-stage">
        <div class="stage-hud-bar" id="stage-hud-header"></div>
        <div class="room-banner-slot" id="room-banner-slot"></div>
        <div class="clipboard-armed-slot" id="clipboard-armed-slot" hidden></div>
        <canvas class="stage-canvas" id="stage-canvas" aria-hidden="true"></canvas>
        <svg class="patch-cable-layer" id="patch-cable-layer" aria-hidden="true"></svg>
        <div class="spatial-nodes" id="spatial-nodes"></div>
        <div class="empty-radar-slot" id="empty-radar-slot"></div>
        <div class="radar-footer-tip" id="radar-footer-tip"></div>
      </div>
    `;

    this.hudHeaderEl = this.container.querySelector('#stage-hud-header')!;
    this.roomBannerSlot = this.container.querySelector('#room-banner-slot')!;
    this.stageEl = this.container.querySelector('#radar-stage')!;
    this.armedSlotEl = this.container.querySelector('#clipboard-armed-slot')!;
    this.nodesLayerEl = this.container.querySelector('#spatial-nodes')!;
    this.emptySlotEl = this.container.querySelector('#empty-radar-slot')!;
    this.footerTipEl = this.container.querySelector('#radar-footer-tip')!;
    this.patchSvgEl = this.container.querySelector('#patch-cable-layer')!;

    const canvas = this.container.querySelector<HTMLCanvasElement>('#stage-canvas')!;
    this.stageCanvas = new StageCanvasEngine(canvas);

    this.resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        this.stageCanvas.resize(width, height);
        this.updateSpatialLayout();
      }
    });
    this.resizeObserver.observe(this.stageEl);

    // Subtle spatial pointer parallax in orbit mode
    this.stageEl.addEventListener('pointermove', (e) => {
      if (this.theme !== 'orbit') return;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
      const rect = this.stageEl.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      const ny = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
      this.stageEl.style.setProperty('--parallax-x', `${(nx * 6).toFixed(2)}px`);
      this.stageEl.style.setProperty('--parallax-y', `${(ny * 5).toFixed(2)}px`);
    });
    this.stageEl.addEventListener('pointerleave', () => {
      this.stageEl.style.setProperty('--parallax-x', '0px');
      this.stageEl.style.setProperty('--parallax-y', '0px');
    });

    // Global drag tether visualization
    window.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      this.dragDepth++;
      this.stageEl.dataset.dragging = 'true';
    });
    window.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      const rect = this.stageEl.getBoundingClientRect();
      this.stageCanvas.setDragTether(
        { x: e.clientX - rect.left, y: e.clientY - rect.top },
        this.hoveredPeerId,
      );
    });
    window.addEventListener('dragleave', () => {
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) {
        delete this.stageEl.dataset.dragging;
        this.stageCanvas.setDragTether(null, null);
      }
    });
    window.addEventListener('drop', () => {
      this.dragDepth = 0;
      this.hoveredPeerId = null;
      delete this.stageEl.dataset.dragging;
      this.stageCanvas.setDragTether(null, null);
    });

    this.renderRoomAndHeader();
    this.renderFooterTip();
    this.renderPeers();
  }

  private renderRoomAndHeader(): void {
    const isPrivate = this.currentRoom !== 'lobby';
    const isLan = this.transportMode === 'lan-stream';

    if (this.theme === 'arcade' && this.arcadeStats) {
      const stats = this.arcadeStats;
      const xpPct = Math.min(100, Math.round((stats.xp / Math.max(1, stats.xpToNext)) * 100));
      const comboBadge =
        stats.combo >= 2
          ? `<span class="arcade-combo-pill tabular" id="arcade-combo-pill">🔥 ×${stats.combo}</span>`
          : '';
      const modePill = isLan
        ? `<span class="arcade-grade-pill tabular" id="arcade-speed-grade" data-grade="IDLE">⚡ 中转待命</span>`
        : `<span class="arcade-grade-pill tabular" id="arcade-speed-grade" data-grade="IDLE">🔗 P2P 待命</span>`;

      this.hudHeaderEl.innerHTML = `
        <div class="arcade-hud-left">
          <span class="arcade-lv-pill tabular">LV.${stats.level}</span>
          <div class="arcade-rank-col">
            <div class="arcade-rank-top">
              <strong>${escapeHtml(stats.rankTitle)}</strong>
              <span class="arcade-peer-count tabular">· ${isPrivate ? '密室' : '大厅'} ${this.peers.length} 基地</span>
            </div>
            <div class="arcade-xp-row" title="经验值 ${stats.xp} / ${stats.xpToNext}">
              <div class="arcade-xp-track"><div class="arcade-xp-fill" style="width:${xpPct}%"></div></div>
              <span class="arcade-xp-num tabular">${stats.xp}/${stats.xpToNext}</span>
            </div>
          </div>
        </div>
        <div class="arcade-hud-right">
          ${comboBadge}
          <span class="arcade-score-pill tabular" title="累计积分">★ ${stats.score.toLocaleString()}</span>
          ${modePill}
        </div>
      `;
    } else {
      const modeBadge = isLan
        ? `<span class="stage-mode-badge" data-mode="lan-stream">⚡ 经服务器高速中转</span>`
        : `<span class="stage-mode-badge" data-mode="webrtc">🔗 纯 P2P 直连</span>`;
      const subCopy = isLan
        ? `发现 ${this.peers.length} 台设备 · 内存零落盘极速中转`
        : `发现 ${this.peers.length} 台设备 · 端到端直传`;

      this.hudHeaderEl.innerHTML = `
        <div class="stage-hud-titles">
          <h1 class="panel-title">${isPrivate ? '私密房间设备' : '局域网在线终端'}</h1>
          <p class="panel-subtitle tabular">${subCopy}</p>
        </div>
        ${modeBadge}
      `;
    }

    this.roomBannerSlot.innerHTML = isPrivate
      ? `<div class="room-banner">
          <div>
            <div class="panel-subtitle">当前私密房间码</div>
            <div class="room-code-display tabular">${escapeHtml(this.currentRoom)}</div>
          </div>
          <div style="display:flex;gap:0.45rem;">
            <button type="button" class="btn btn-soft" data-action="show-qr">二维码</button>
            <button type="button" class="btn btn-ghost" data-action="leave-room">返回大厅</button>
          </div>
        </div>`
      : '';

    this.roomBannerSlot.querySelector('[data-action="show-qr"]')?.addEventListener('click', () => {
      this.callbacks.onOpenRoomQr();
    });
    this.roomBannerSlot.querySelector('[data-action="leave-room"]')?.addEventListener('click', () => {
      this.callbacks.onLeaveRoom();
    });
  }

  private renderFooterTip(): void {
    const showRelay = this.shouldShowRelayHub();
    if (this.theme === 'arcade') {
      const rightTip = showRelay
        ? '🚀 经中转服务器内存零落盘 · 极速赢 S/SSS 评分'
        : '🛰️ 纯 WebRTC P2P 直连 · 无伤通关拿连击';
      this.footerTipEl.innerHTML = `
        <span>拖入补给或悬停基地 Ctrl+V 发射文件</span>
        <span>${rightTip}</span>
      `;
      return;
    }
    const rightTip = showRelay
      ? '⚡ 内存零落盘高速中转 · 吃满 Wi-Fi 带宽'
      : '🔗 端到端 DTLS 4 通道直连 · 不经服务端';
    this.footerTipEl.innerHTML = `
      <span>拖入文件或悬停终端按 Ctrl+V 粘贴文件/图片</span>
      <span>${rightTip}</span>
    `;
  }

  private syncRelayVisibility(): void {
    const showRelay = this.shouldShowRelayHub();
    this.nodesLayerEl.dataset.showRelay = showRelay ? 'true' : 'false';
    const relaySlot = this.nodesLayerEl.querySelector<HTMLElement>('#relay-hub-slot');
    if (relaySlot) {
      relaySlot.dataset.visible = showRelay ? 'true' : 'false';
    }
  }

  private renderPeers(): void {
    const isPrivate = this.currentRoom !== 'lobby';
    const showRelay = this.shouldShowRelayHub();

    if (this.peers.length === 0) {
      this.emptySlotEl.hidden = false;
      this.emptySlotEl.innerHTML = `
        <div class="empty-radar">
          <div class="empty-radar-icon">
            ${renderDeviceMascotSvg('laptop', 'idle-radar', 44)}
          </div>
          <h2 class="empty-radar-title">${isPrivate ? '正在等待好友加入房间' : '正在扫描同一局域网下的在线终端'}</h2>
          <p class="panel-subtitle">让另一台电脑或手机打开本页，即可发送大文件、文件夹与消息。</p>
          <button type="button" class="btn btn-soft" data-action="show-qr-empty">扫码快速打开</button>
        </div>
      `;
      this.emptySlotEl.querySelector('[data-action="show-qr-empty"]')?.addEventListener('click', () => {
        this.callbacks.onOpenRoomQr();
      });
    } else {
      this.emptySlotEl.hidden = true;
      this.emptySlotEl.innerHTML = '';
    }

    const cardsHtml = this.peers
      .map((peer) => {
        const palette = pickAvatarPalette(peer.id);
        const typeLabel = DEVICE_TYPE_LABELS[peer.deviceType] || '设备';
        const rtc = this.rtcSnapshots.get(peer.id);
        const state = rtc?.state ?? 'idle';
        const statusLabel = this.formatPeerStatusLabel(state);
        const isNew = !this.knownPeerIds.has(peer.id);
        this.knownPeerIds.add(peer.id);
        const selected = peer.id === this.selectedPeerId;

        return `
          <button
            type="button"
            class="peer-card ${isNew ? 'is-entering' : ''}"
            data-peer-id="${escapeHtml(peer.id)}"
            data-rtc-state="${state}"
            aria-pressed="${selected ? 'true' : 'false'}"
          >
            <span class="reticle-corners" aria-hidden="true"></span>
            <span class="patch-jack" aria-hidden="true"></span>
            <span class="peer-avatar-wrap">
              <svg class="peer-ring-svg" viewBox="0 0 64 64" aria-hidden="true">
                <circle class="peer-ring-track" cx="32" cy="32" r="28" />
                <circle class="peer-ring-fill" cx="32" cy="32" r="28" />
              </svg>
              <span class="peer-avatar" style="background-color:${palette.bg};">
                ${renderDeviceMascotSvg(peer.deviceType, peer.id, 34)}
              </span>
            </span>
            <span class="peer-name">${escapeHtml(peer.name)}</span>
            <span class="peer-type-line">${escapeHtml(typeLabel)}</span>
            <span class="peer-status-line">
              <span class="status-dot" data-state="${state}" aria-hidden="true"></span>
              <span class="peer-status-text">${statusLabel}</span>
            </span>
          </button>
        `;
      })
      .join('');

    const relayHtml = `
      <div class="relay-hub-slot" id="relay-hub-slot" data-visible="${showRelay ? 'true' : 'false'}">
        <button type="button" class="relay-hub-node" data-active="false" title="中转服务器 · 内存零落盘流式转发（点击查看说明）">
          <span class="patch-jack patch-jack-top" aria-hidden="true"></span>
          <span class="patch-jack patch-jack-bottom" aria-hidden="true"></span>
          <span class="relay-hub-icon">${renderRelayServerSvg(24)}</span>
          <span class="relay-hub-text">
            <span class="relay-hub-title">中转服务器</span>
            <span class="relay-hub-sub tabular" id="relay-hub-sub">内存零落盘 · 就绪</span>
          </span>
          <span class="relay-hub-leds" aria-hidden="true"><i></i><i></i></span>
        </button>
      </div>
    `;

    this.nodesLayerEl.dataset.showRelay = showRelay ? 'true' : 'false';
    this.nodesLayerEl.dataset.empty = this.peers.length === 0 ? 'true' : 'false';
    this.nodesLayerEl.innerHTML = `${cardsHtml}${relayHtml}<div class="self-beacon-slot" id="self-beacon-slot"></div>`;
    this.renderSelfBeacon();

    this.nodesLayerEl.querySelector('.relay-hub-node')?.addEventListener('click', () => {
      this.callbacks.onClickRelayHub?.();
    });

    for (const card of this.nodesLayerEl.querySelectorAll<HTMLButtonElement>('.peer-card')) {
      const peerId = card.dataset.peerId;
      if (!peerId) continue;

      card.addEventListener('click', () => {
        this.callbacks.onSelectPeer(peerId);
      });

      card.addEventListener('pointerenter', () => {
        this.callbacks.onHoverPeer?.(peerId);
      });

      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        this.hoveredPeerId = peerId;
        card.classList.add('is-drop-target');
      });

      card.addEventListener('dragleave', () => {
        if (this.hoveredPeerId === peerId) {
          this.hoveredPeerId = null;
        }
        card.classList.remove('is-drop-target');
      });

      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        this.hoveredPeerId = null;
        card.classList.remove('is-drop-target');
        if (!e.dataTransfer) return;
        const selection = await collectFromDataTransfer(e.dataTransfer);
        if (selection.files.length > 0) {
          this.callbacks.onDropFilesOnPeer(peerId, selection, card);
        }
      });
    }

    this.updatePeerTransferRings();
    this.updateSpatialLayout();

    // Emit subtle join ripple for newly discovered peers
    requestAnimationFrame(() => {
      const stageRect = this.stageEl.getBoundingClientRect();
      if (stageRect.width === 0) return;
      for (const card of this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card.is-entering')) {
        const r = card.getBoundingClientRect();
        this.stageCanvas.emitBurst(
          r.left - stageRect.left + r.width / 2,
          r.top - stageRect.top + r.height / 2,
          'join',
        );
      }
    });
  }

  private renderSelfBeacon(): void {
    const slot = this.nodesLayerEl.querySelector<HTMLElement>('#self-beacon-slot');
    if (!slot) return;

    slot.innerHTML = `
      <button type="button" class="self-beacon" title="本机发射信标 · 点击改名">
        <span class="self-beacon-pulse" aria-hidden="true"></span>
        <span class="self-beacon-core">
          <span class="self-online-dot" data-status="${escapeHtml(this.selfStatus)}" aria-hidden="true"></span>
          <span class="self-beacon-name">${escapeHtml(this.selfName)}</span>
        </span>
      </button>
    `;

    slot.querySelector('.self-beacon')?.addEventListener('click', () => {
      this.callbacks.onClickSelf();
    });
  }

  private formatPeerStatusLabel(state: string): string {
    return state === 'connected'
      ? '通道就绪'
      : state === 'connecting'
        ? '握手中'
        : state === 'reconnecting'
          ? '重连中'
          : state === 'failed'
            ? '连接受阻'
            : '点击开启对话';
  }

  private updatePeerCardStatus(peerId: string): void {
    const card = this.getPeerCardElement(peerId);
    if (!card) return;
    const state = this.rtcSnapshots.get(peerId)?.state ?? 'idle';
    card.dataset.rtcState = state;
    const dot = card.querySelector<HTMLElement>('.status-dot');
    if (dot) dot.dataset.state = state;
    const text = card.querySelector<HTMLElement>('.peer-status-text');
    if (text) text.textContent = this.formatPeerStatusLabel(state);
  }

  private getPeerActiveTransfer(peerId: string): PeerTransferVisualState {
    const relevant = this.transfers.filter(
      (t) => t.peerId === peerId && (t.status === 'transferring' || t.status === 'verifying' || t.status === 'paused'),
    );
    if (relevant.length === 0) {
      return {
        transferring: false,
        progress: 0,
        speedBps: 0,
        direction: 'send',
        transportMode: this.transportMode,
        isFolder: false,
      };
    }

    let total = 0;
    let done = 0;
    let speedBps = 0;
    let transferring = false;
    let latestActive = relevant[relevant.length - 1];
    for (const t of relevant) {
      total += t.totalBytes;
      done += t.bytesTransferred;
      if (t.status === 'transferring' || t.status === 'verifying') {
        transferring = true;
        speedBps += t.speedBps || 0;
        latestActive = t;
      }
    }
    const progress = total > 0 ? Math.min(1, done / total) : 0;
    return {
      transferring,
      progress,
      speedBps,
      direction: latestActive.direction,
      transportMode: latestActive.transportMode ?? this.transportMode,
      isFolder: latestActive.isFolder || latestActive.files.length > 1,
    };
  }

  private updatePeerTransferRings(): boolean {
    let stateChanged = false;
    const circumference = 2 * Math.PI * 28;
    const stateMap = new Map<string, PeerTransferVisualState>();
    let relaySpeedBps = 0;
    let totalActiveSpeedBps = 0;
    let relayActive = false;
    let anyTransferring = false;

    for (const card of this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card')) {
      const peerId = card.dataset.peerId;
      if (!peerId) continue;
      const st = this.getPeerActiveTransfer(peerId);
      stateMap.set(peerId, st);

      if (st.transferring) {
        anyTransferring = true;
        totalActiveSpeedBps += st.speedBps;
        if (st.transportMode === 'lan-stream') {
          relayActive = true;
          relaySpeedBps += st.speedBps;
        }
      }

      const nextFlag = st.transferring ? 'true' : 'false';
      if (card.dataset.transferring !== nextFlag) {
        card.dataset.transferring = nextFlag;
        stateChanged = true;
      }
      card.dataset.transferDir = st.direction;
      const fill = card.querySelector<SVGCircleElement>('.peer-ring-fill');
      if (fill) {
        const activeProgress = st.transferring || st.progress > 0 ? Math.max(0.04, st.progress) : 0;
        fill.style.strokeDasharray = `${circumference}`;
        fill.style.strokeDashoffset = `${circumference * (1 - activeProgress)}`;
      }
    }

    const relayNode = this.nodesLayerEl.querySelector<HTMLElement>('.relay-hub-node');
    const relaySub = this.nodesLayerEl.querySelector<HTMLElement>('#relay-hub-sub');
    if (relayNode) {
      relayNode.dataset.active = relayActive ? 'true' : 'false';
    }
    if (relaySub) {
      if (this.theme === 'arcade') {
        const g = getSpeedGrade(relaySpeedBps);
        relaySub.textContent = relayActive
          ? `⚡ ${formatBytes(relaySpeedBps)}/s · ${g.grade}级加速`
          : '⚡ 跃迁加速门 · 零落盘';
      } else {
        relaySub.textContent = relayActive
          ? `⚡ ${formatBytes(relaySpeedBps)}/s 转发中`
          : '内存零落盘 · 就绪';
      }
    }

    const gradeEl = this.hudHeaderEl.querySelector<HTMLElement>('#arcade-speed-grade');
    if (gradeEl) {
      if (anyTransferring) {
        const g = getSpeedGrade(totalActiveSpeedBps);
        gradeEl.dataset.grade = g.grade;
        gradeEl.textContent =
          g.grade === 'IDLE'
            ? '⚡ 充能中'
            : `${g.grade} · ${g.label} ${formatBytes(totalActiveSpeedBps)}/s`;
      } else {
        gradeEl.dataset.grade = 'IDLE';
        gradeEl.textContent = this.transportMode === 'lan-stream' ? '⚡ 中转待命' : '🔗 P2P 待命';
      }
    }

    this.stageCanvas.updateTransferStates(stateMap, relaySpeedBps);
    return stateChanged;
  }

  private scheduleGeometrySync(): void {
    for (const id of this.settleTimers) {
      clearTimeout(id);
    }
    this.settleTimers = [];
    requestAnimationFrame(() => this.syncGeometryToCanvasAndSvg());
    this.settleTimers.push(
      window.setTimeout(() => this.syncGeometryToCanvasAndSvg(), 190),
      window.setTimeout(() => this.syncGeometryToCanvasAndSvg(), 380),
    );
  }

  private updateSpatialLayout(): void {
    const nodesRect = this.nodesLayerEl.getBoundingClientRect();
    const w = nodesRect.width;
    const h = nodesRect.height;
    if (w <= 0 || h <= 0) return;

    const cards = Array.from(this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card'));
    const relaySlot = this.nodesLayerEl.querySelector<HTMLElement>('.relay-hub-slot');
    const selfSlot = this.nodesLayerEl.querySelector<HTMLElement>('.self-beacon-slot');
    const showRelay = this.shouldShowRelayHub();

    // In tactile theme OR when peer count exceeds spatial budget, switch to responsive deck positioning
    const useDeckFlow = this.theme === 'tactile' || cards.length > 8;
    this.nodesLayerEl.dataset.layout = useDeckFlow ? 'deck' : 'spatial';

    if (useDeckFlow) {
      for (const card of cards) {
        card.style.removeProperty('left');
        card.style.removeProperty('top');
      }
      if (relaySlot) {
        relaySlot.style.removeProperty('left');
        relaySlot.style.removeProperty('top');
      }
      if (selfSlot) {
        selfSlot.style.removeProperty('left');
        selfSlot.style.removeProperty('top');
      }
      this.scheduleGeometrySync();
      return;
    }

    const isCompact = w < 520;
    const cardHalfW = isCompact ? 62 : 76;
    const cardHalfH = isCompact ? 62 : 74;
    const cx = w / 2;

    if (this.theme === 'radar') {
      const selfY = h - (isCompact ? 34 : 42);
      if (showRelay) {
        const relayY = cards.length === 0 ? Math.max(h * 0.62, selfY - 64) : clamp(h * (isCompact ? 0.56 : 0.54), cardHalfH + 74, selfY - 66);
        if (relaySlot) {
          relaySlot.style.left = `${cx}px`;
          relaySlot.style.top = `${relayY}px`;
        }
        if (selfSlot) {
          selfSlot.style.left = `${cx}px`;
          selfSlot.style.top = `${selfY}px`;
        }

        const count = cards.length;
        const maxSafeRx = Math.max(72, w / 2 - cardHalfW - 14);
        const topSafeY = cardHalfH + 14;
        const maxUpperSpan = Math.max(48, relayY - topSafeY - 36);

        cards.forEach((card, idx) => {
          if (count === 1) {
            card.style.left = `${cx}px`;
            card.style.top = `${clamp(relayY - maxUpperSpan * 0.84, topSafeY, relayY - cardHalfH - 42)}px`;
            return;
          }
          const t = idx / (count - 1);
          const angle = -Math.PI * 0.86 + t * Math.PI * 0.72;
          const tier = count > 4 && idx % 2 === 1 ? 0.76 : 1;
          const rx = Math.min(maxSafeRx, Math.max(100, w * 0.36)) * tier;
          const ry = Math.min(maxUpperSpan, Math.max(96, h * 0.34)) * tier;
          const x = clamp(cx + Math.cos(angle) * rx, cardHalfW + 10, w - cardHalfW - 10);
          const y = clamp(relayY + Math.sin(angle) * ry, topSafeY, relayY - cardHalfH - 40);
          card.style.left = `${x}px`;
          card.style.top = `${y}px`;
        });
      } else {
        const cy = cards.length === 0 ? h * 0.62 : h * 0.5;
        if (selfSlot) {
          selfSlot.style.left = `${cx}px`;
          selfSlot.style.top = `${cy}px`;
        }
        if (relaySlot) {
          relaySlot.style.left = `${cx}px`;
          relaySlot.style.top = `${cy}px`;
        }

        const maxSafeRx = Math.max(72, w / 2 - cardHalfW - 14);
        const maxSafeRy = Math.max(88, h / 2 - cardHalfH - 14);
        const count = cards.length;
        cards.forEach((card, idx) => {
          const angle = -Math.PI / 2 + (idx * (Math.PI * 2)) / Math.max(1, count);
          const tierFactor = count <= 4 ? 0.92 : idx % 2 === 0 ? 0.94 : 0.72;
          const rx = Math.min(maxSafeRx, Math.max(92, w * 0.36)) * tierFactor;
          const ry = Math.min(maxSafeRy, Math.max(isCompact ? 112 : 132, h * 0.38)) * tierFactor;
          const x = clamp(cx + Math.cos(angle) * rx, cardHalfW + 10, w - cardHalfW - 10);
          const y = clamp(cy + Math.sin(angle) * ry, cardHalfH + 12, h - cardHalfH - 12);
          card.style.left = `${x}px`;
          card.style.top = `${y}px`;
        });
      }
    } else {
      // Orbit theme
      const selfY = h - (isCompact ? 38 : 44);
      if (selfSlot) {
        selfSlot.style.left = `${cx}px`;
        selfSlot.style.top = `${selfY}px`;
      }

      const count = cards.length;
      const safeTop = cardHalfH + 14;
      const relayY = showRelay
        ? count === 0
          ? selfY - (isCompact ? 56 : 62)
          : clamp(h * (isCompact ? 0.65 : 0.63), safeTop + cardHalfH + 46, selfY - (isCompact ? 58 : 66))
        : selfY;

      if (relaySlot) {
        relaySlot.style.left = `${cx}px`;
        relaySlot.style.top = `${relayY}px`;
      }

      const safeBottom = showRelay
        ? Math.max(safeTop + 18, relayY - cardHalfH - (isCompact ? 46 : 54))
        : Math.max(safeTop + 40, selfY - cardHalfH - 58);

      cards.forEach((card, idx) => {
        if (count === 1) {
          card.style.left = `${cx}px`;
          const targetY = showRelay
            ? clamp(safeTop + (safeBottom - safeTop) * 0.48, safeTop, safeBottom)
            : clamp(h * 0.38, safeTop, safeBottom);
          card.style.top = `${targetY}px`;
          return;
        }
        const rowSize = isCompact ? Math.min(2, count) : Math.min(4, count);
        const row = Math.floor(idx / rowSize);
        const col = idx % rowSize;
        const itemsInRow = Math.min(rowSize, count - row * rowSize);
        const t = itemsInRow === 1 ? 0.5 : col / (itemsInRow - 1);
        const angleSpread = itemsInRow === 2 ? 0.44 : itemsInRow === 3 ? 0.64 : 0.78;
        const theta = (t - 0.5) * Math.PI * angleSpread;

        const anchorY = showRelay ? relayY : selfY;
        const maxSpanX = Math.max(96, w / 2 - cardHalfW - 18);
        const arcSpanX = Math.min(maxSpanX, Math.max(150, itemsInRow * (isCompact ? 82 : 112)));
        const arcRadiusY = clamp((anchorY - safeTop) * (row === 0 ? 0.68 : 0.42), 92, 230);
        const x = clamp(cx + Math.sin(theta) * arcSpanX, cardHalfW + 10, w - cardHalfW - 10);
        const y = clamp(anchorY - Math.cos(theta) * arcRadiusY - row * 22, safeTop, safeBottom);
        card.style.left = `${x}px`;
        card.style.top = `${y}px`;
      });
    }

    this.scheduleGeometrySync();
  }

  private syncGeometryToCanvasAndSvg(): void {
    const stageRect = this.stageEl.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) return;

    const selfEl = this.nodesLayerEl.querySelector<HTMLElement>('.self-beacon');
    const selfAnchor = { x: stageRect.width / 2, y: stageRect.height * 0.84 };
    let selfTopY = selfAnchor.y - 16;
    if (selfEl) {
      const r = selfEl.getBoundingClientRect();
      if (r.width > 0) {
        selfAnchor.x = r.left - stageRect.left + r.width / 2;
        selfAnchor.y = r.top - stageRect.top + r.height / 2;
        selfTopY = r.top - stageRect.top;
      }
    }

    const showRelay = this.shouldShowRelayHub();
    const relayEl = this.nodesLayerEl.querySelector<HTMLElement>('.relay-hub-node');
    let relayAnchor: RelayAnchor | null = null;
    let relayTopY = 0;
    let relayBottomY = 0;
    if (relayEl && showRelay) {
      const rr = relayEl.getBoundingClientRect();
      if (rr.width > 0) {
        relayAnchor = {
          x: rr.left - stageRect.left + rr.width / 2,
          y: rr.top - stageRect.top + rr.height / 2,
          visible: true,
          active: relayEl.dataset.active === 'true',
          speedBps: 0,
        };
        relayTopY = rr.top - stageRect.top;
        relayBottomY = rr.bottom - stageRect.top;
      }
    }

    let totalRelaySpeed = 0;
    const peerAnchors = Array.from(this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card')).map(
      (card) => {
        const id = card.dataset.peerId || '';
        const r = card.getBoundingClientRect();
        const rtc = this.rtcSnapshots.get(id)?.state ?? 'idle';
        const transfer = this.getPeerActiveTransfer(id);
        if (transfer.transferring && transfer.transportMode === 'lan-stream') {
          totalRelaySpeed += transfer.speedBps;
        }
        return {
          id,
          x: r.left - stageRect.left + r.width / 2,
          y: r.top - stageRect.top + r.height / 2,
          jackY: r.bottom - stageRect.top,
          selected: id === this.selectedPeerId,
          connected: rtc === 'connected',
          transferring: transfer.transferring,
          progress: transfer.progress,
          speedBps: transfer.speedBps,
          direction: transfer.direction,
          transportMode: transfer.transportMode,
          isFolder: transfer.isFolder,
        };
      },
    );

    if (relayAnchor) {
      relayAnchor.speedBps = totalRelaySpeed;
    }

    this.stageCanvas.setGeometry(selfAnchor, peerAnchors, relayAnchor, this.transportMode);
    this.renderPatchCables(
      selfAnchor.x,
      selfTopY,
      relayAnchor ? { x: relayAnchor.x, topY: relayTopY, bottomY: relayBottomY, active: relayAnchor.active, speedBps: totalRelaySpeed } : null,
      peerAnchors,
    );
  }

  private renderPatchCables(
    selfX: number,
    selfTopY: number,
    relay: { x: number; topY: number; bottomY: number; active: boolean; speedBps: number } | null,
    peers: Array<{
      id: string;
      x: number;
      y: number;
      jackY: number;
      selected: boolean;
      connected: boolean;
      transferring: boolean;
      speedBps: number;
    }>,
  ): void {
    if (this.theme !== 'tactile') {
      if (this.patchSvgEl.innerHTML !== '') {
        this.patchSvgEl.innerHTML = '';
      }
      return;
    }

    const stageRect = this.stageEl.getBoundingClientRect();
    this.patchSvgEl.setAttribute('viewBox', `0 0 ${stageRect.width} ${stageRect.height}`);

    const cableHtml: string[] = [];

    const activePeers = peers.filter((p) => p.connected || p.selected || p.transferring);

    if (relay && (activePeers.length > 0 || peers.length > 0)) {
      const trunkCls = relay.active
        ? 'is-active'
        : activePeers.some((p) => p.selected)
          ? 'is-selected'
          : activePeers.some((p) => p.connected)
            ? 'is-linked'
            : '';
      const dy = Math.max(12, selfTopY - relay.bottomY);
      const sag = Math.min(28, dy * 0.4);
      const d = `M ${relay.x} ${relay.bottomY} C ${relay.x} ${relay.bottomY + sag}, ${selfX} ${selfTopY - sag}, ${selfX} ${selfTopY}`;
      const dur = speedToCableDuration(relay.speedBps);
      const styleAttr = relay.active ? ` style="animation-duration:${dur}s"` : '';
      cableHtml.push(`
        <path class="patch-cable-shadow" d="${d}" />
        <path class="patch-cable ${trunkCls}" d="${d}"${styleAttr} />
      `);
    }

    for (const p of activePeers) {
      const startX = p.x;
      const startY = p.jackY;
      const endX = relay ? relay.x : selfX;
      const endY = relay ? relay.topY : selfTopY;
      const dy = Math.max(20, endY - startY);
      const sag = Math.min(64, dy * 0.52);
      const cp1x = startX;
      const cp1y = startY + sag;
      const cp2x = endX;
      const cp2y = endY - sag * 0.55;
      const d = `M ${startX} ${startY} C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${endX} ${endY}`;
      const cls = p.transferring ? 'is-active' : p.selected ? 'is-selected' : 'is-linked';
      const dur = speedToCableDuration(p.speedBps);
      const styleAttr = p.transferring ? ` style="animation-duration:${dur}s"` : '';
      cableHtml.push(`
        <path class="patch-cable-shadow" d="${d}" />
        <path class="patch-cable ${cls}" d="${d}"${styleAttr} />
      `);
    }

    this.patchSvgEl.innerHTML = cableHtml.join('');
  }
}

function speedToCableDuration(speedBps: number): string {
  const mbps = Math.max(0, speedBps) / (1024 * 1024);
  const norm = Math.min(1, Math.log10(1 + mbps * 0.9) / Math.log10(1 + 120 * 0.9));
  return (1.3 - norm * 0.95).toFixed(2);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
