import type { PeerConnectionSnapshot } from '../net/rtc';
import { getDeviceTypeLabel, type DeviceType, type PeerInfo } from '../net/signaling';
import { collectFromDataTransfer, type CollectedSelection } from '../transfer/folder-reader';
import { formatBytes, type TransferProgressSnapshot, type TransportMode } from '../transfer/protocol';
import { getRankTitle, getSpeedGrade, type ArcadeStatsSnapshot } from './arcade-stats';
import { pickAvatarPalette, renderDeviceMascotSvg, renderRelayServerSvg } from './icons';
import { formatTransferTitle, t } from './i18n';
import { StageCanvasEngine, type PeerTransferVisualState, type RelayAnchor } from './stage-canvas';
import type { ColorScheme } from './theme';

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
  private arcadeStats: ArcadeStatsSnapshot = {
    level: 1,
    xp: 0,
    xpToNext: 120,
    score: 0,
    combo: 0,
    missionsCompleted: 0,
    totalBytesDelivered: 0,
    rankTitle: '星际见习官',
  };

  private stageEl!: HTMLElement;
  private hudHeaderEl!: HTMLElement;
  private roomBannerSlot!: HTMLElement;
  private nodesLayerEl!: HTMLElement;
  private emptySlotEl!: HTMLElement;
  private armedSlotEl!: HTMLElement;
  private footerTipEl!: HTMLElement;
  private stageCanvas!: StageCanvasEngine;
  private resizeObserver: ResizeObserver | null = null;
  private settleTimers: number[] = [];
  private hoveredPeerId: string | null = null;
  private armedPreviewUrl: string | null = null;
  private armedSelection: CollectedSelection | null = null;
  private dragDepth = 0;

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: LobbyCallbacks,
  ) {
    this.mountShell();
  }

  rerenderLocale(): void {
    this.arcadeStats = {
      ...this.arcadeStats,
      rankTitle: getRankTitle(this.arcadeStats.level),
    };
    this.renderRoomAndHeader();
    this.renderFooterTip();
    this.renderPeers();
    this.updatePeerTransferRings();
    this.updateSpatialLayout();
    if (this.armedSelection) {
      this.setArmedClipboard(this.armedSelection);
    }
  }

  setAppearance(scheme: ColorScheme): void {
    this.stageCanvas.setAppearance(scheme);
    this.renderRoomAndHeader();
    this.renderFooterTip();
    this.updatePeerTransferRings();
    this.updateSpatialLayout();
  }

  setArcadeStats(stats: ArcadeStatsSnapshot): void {
    this.arcadeStats = stats;
    this.renderRoomAndHeader();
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
    this.armedSelection = selection;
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
    const title = formatTransferTitle(selection.isFolder, selection.rootName, selection.files);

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
          <div class="armed-title">${t('已读取剪贴板：', 'Clipboard ready: ')}${escapeHtml(title)}</div>
          <div class="panel-subtitle tabular">${formatBytes(totalBytes)} · ${t('点击任意对方终端立即发送', 'Click any peer node to send immediately')}</div>
        </div>
        <button type="button" class="btn btn-ghost" id="btn-cancel-armed-paste">${t('取消', 'Cancel')}</button>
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
    this.stageCanvas.emitFloatingText(
      cx,
      r.top - stageRect.top + 8,
      rewardText || '★ MISSION CLEAR!',
      'gold',
    );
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

    const stats = this.arcadeStats;
    const xpPct = Math.min(100, Math.round((stats.xp / Math.max(1, stats.xpToNext)) * 100));
    const comboBadge =
      stats.combo >= 2
        ? `<span class="arcade-combo-pill tabular" id="arcade-combo-pill">🔥 ×${stats.combo}</span>`
        : '';
    const modePill = isLan
      ? `<span class="arcade-grade-pill tabular" id="arcade-speed-grade" data-grade="IDLE">⚡ ${t('中转待命', 'Relay Ready')}</span>`
      : `<span class="arcade-grade-pill tabular" id="arcade-speed-grade" data-grade="IDLE">🔗 ${t('P2P 待命', 'P2P Ready')}</span>`;

    const scopeLabel = isPrivate ? t('密室', 'Room') : t('大厅', 'Lobby');
    const unitLabel = t('基地', this.peers.length === 1 ? 'peer' : 'peers');

    this.hudHeaderEl.innerHTML = `
      <div class="arcade-hud-left">
        <span class="arcade-lv-pill tabular">LV.${stats.level}</span>
        <div class="arcade-rank-col">
          <div class="arcade-rank-top">
            <strong>${escapeHtml(stats.rankTitle)}</strong>
            <span class="arcade-peer-count tabular">· ${scopeLabel} ${this.peers.length} ${unitLabel}</span>
          </div>
          <div class="arcade-xp-row" title="${t('经验值', 'XP')} ${stats.xp} / ${stats.xpToNext}">
            <div class="arcade-xp-track"><div class="arcade-xp-fill" style="width:${xpPct}%"></div></div>
            <span class="arcade-xp-num tabular">${stats.xp}/${stats.xpToNext}</span>
          </div>
        </div>
      </div>
      <div class="arcade-hud-right">
        ${comboBadge}
        <span class="arcade-score-pill tabular" title="${t('累计积分', 'Total Score')}">★ ${stats.score.toLocaleString()}</span>
        ${modePill}
      </div>
    `;

    this.roomBannerSlot.innerHTML = isPrivate
      ? `<div class="room-banner">
          <div>
            <div class="panel-subtitle">${t('当前私密房间码', 'Private Room Code')}</div>
            <div class="room-code-display tabular">${escapeHtml(this.currentRoom)}</div>
          </div>
          <div style="display:flex;gap:0.45rem;">
            <button type="button" class="btn btn-soft" data-action="show-qr">${t('二维码', 'QR Code')}</button>
            <button type="button" class="btn btn-ghost" data-action="leave-room">${t('返回大厅', 'Leave Room')}</button>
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
    const rightTip = showRelay
      ? t('🚀 经中转服务器内存零落盘 · 极速赢 S/SSS 评分', '🚀 Zero-disk LAN Relay · Hit S/SSS speeds')
      : t('🛰️ 纯 WebRTC P2P 直连 · 无伤通关拿连击', '🛰️ Pure WebRTC P2P · End-to-end encrypted');
    this.footerTipEl.innerHTML = `
      <span>${t('拖入补给或悬停基地 Ctrl+V 发射文件', 'Drop files or hover a peer & press Ctrl+V')}</span>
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
          <h2 class="empty-radar-title">${isPrivate ? t('正在等待好友加入房间', 'Waiting for peers to join room') : t('正在扫描同一局域网下的在线终端', 'Scanning for online devices on your LAN')}</h2>
          <p class="panel-subtitle">${t('让另一台电脑或手机打开本页，即可发送大文件、文件夹与消息。', 'Open this page on another device to share large files, folders, and messages.')}</p>
          <button type="button" class="btn btn-soft" data-action="show-qr-empty">${t('扫码快速打开', 'Open via QR Code')}</button>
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
        const typeLabel = getDeviceTypeLabel(peer.deviceType);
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
        <button type="button" class="relay-hub-node" data-active="false" title="${t('中转服务器 · 内存零落盘流式转发（点击查看说明）', 'LAN Relay Server · Zero-disk memory stream (click for info)')}">
          <span class="relay-hub-icon">${renderRelayServerSvg(24)}</span>
          <span class="relay-hub-text">
            <span class="relay-hub-title">${t('中转服务器', 'LAN Relay')}</span>
            <span class="relay-hub-sub tabular" id="relay-hub-sub">${t('内存零落盘 · 就绪', 'Zero-Disk · Ready')}</span>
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
      <button type="button" class="self-beacon" title="${t('本机发射信标 · 点击改名', 'This device · Click to rename')}">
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
      ? t('通道就绪', 'Ready')
      : state === 'connecting'
        ? t('握手中', 'Connecting')
        : state === 'reconnecting'
          ? t('重连中', 'Reconnecting')
          : state === 'failed'
            ? t('连接受阻', 'Blocked')
            : t('点击开启对话', 'Click to chat');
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
      const g = getSpeedGrade(relaySpeedBps);
      relaySub.textContent = relayActive
        ? t(`⚡ ${formatBytes(relaySpeedBps)}/s · ${g.grade}级加速`, `⚡ ${formatBytes(relaySpeedBps)}/s · ${g.grade} Boost`)
        : t('⚡ 跃迁加速门 · 零落盘', '⚡ Warp Relay · Zero-Disk');
    }

    const gradeEl = this.hudHeaderEl.querySelector<HTMLElement>('#arcade-speed-grade');
    if (gradeEl) {
      if (anyTransferring) {
        const g = getSpeedGrade(totalActiveSpeedBps);
        gradeEl.dataset.grade = g.grade;
        gradeEl.textContent =
          g.grade === 'IDLE'
            ? t('⚡ 充能中', '⚡ Charging')
            : `${g.grade} · ${g.label} ${formatBytes(totalActiveSpeedBps)}/s`;
      } else {
        gradeEl.dataset.grade = 'IDLE';
        gradeEl.textContent =
          this.transportMode === 'lan-stream' ? t('⚡ 中转待命', '⚡ Relay Ready') : t('🔗 P2P 待命', '🔗 P2P Ready');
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

    // When peer count exceeds spatial budget, switch to responsive deck positioning
    const useDeckFlow = cards.length > 8;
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

    this.scheduleGeometrySync();
  }

  private syncGeometryToCanvasAndSvg(): void {
    const stageRect = this.stageEl.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) return;

    const selfEl = this.nodesLayerEl.querySelector<HTMLElement>('.self-beacon');
    const selfAnchor = { x: stageRect.width / 2, y: stageRect.height * 0.84 };
    if (selfEl) {
      const r = selfEl.getBoundingClientRect();
      if (r.width > 0) {
        selfAnchor.x = r.left - stageRect.left + r.width / 2;
        selfAnchor.y = r.top - stageRect.top + r.height / 2;
      }
    }

    const showRelay = this.shouldShowRelayHub();
    const relayEl = this.nodesLayerEl.querySelector<HTMLElement>('.relay-hub-node');
    let relayAnchor: RelayAnchor | null = null;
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
  }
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
