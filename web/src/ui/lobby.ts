import type { PeerConnectionSnapshot } from '../net/rtc';
import { DEVICE_TYPE_LABELS, type DeviceType, type PeerInfo } from '../net/signaling';
import { collectFromDataTransfer, type CollectedSelection } from '../transfer/folder-reader';
import { formatBytes, type TransferProgressSnapshot } from '../transfer/protocol';
import { pickAvatarPalette, renderDeviceMascotSvg } from './icons';
import { StageCanvasEngine } from './stage-canvas';
import type { ColorScheme, ThemeStyle } from './theme';

export interface LobbyCallbacks {
  onSelectPeer: (peerId: string) => void;
  onDropFilesOnPeer: (peerId: string, selection: CollectedSelection, targetEl: HTMLElement) => void;
  onOpenRoomQr: () => void;
  onLeaveRoom: () => void;
  onClickSelf: () => void;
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

  private theme: ThemeStyle = 'orbit';

  private stageEl!: HTMLElement;
  private hudHeaderEl!: HTMLElement;
  private roomBannerSlot!: HTMLElement;
  private nodesLayerEl!: HTMLElement;
  private emptySlotEl!: HTMLElement;
  private armedSlotEl!: HTMLElement;
  private patchSvgEl!: SVGSVGElement;
  private stageCanvas!: StageCanvasEngine;
  private resizeObserver: ResizeObserver | null = null;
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
    const activeChanged = this.updatePeerTransferRings();
    const stateMap = new Map<string, { transferring: boolean; progress: number }>();
    for (const peer of this.peers) {
      stateMap.set(peer.id, this.getPeerActiveTransfer(peer.id));
    }
    this.stageCanvas.updateTransferStates(stateMap);
    if (activeChanged && this.theme === 'tactile') {
      this.syncGeometryToCanvasAndSvg();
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
          <div class="panel-subtitle tabular">${formatBytes(totalBytes)} · 点击任意对方终端立即直传</div>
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
    let fromY = stageRect.height * 0.8;
    if (originEl) {
      const r = originEl.getBoundingClientRect();
      if (r.width > 0) {
        fromX = r.left - stageRect.left + r.width / 2;
        fromY = r.top - stageRect.top + r.height / 2;
      }
    }

    this.stageCanvas.emitBeam(fromX, fromY, toX, toY);
  }

  emitArrival(peerId: string): void {
    const stageRect = this.stageEl.getBoundingClientRect();
    const peerEl = this.getPeerCardElement(peerId);
    if (!peerEl || stageRect.width === 0) return;
    const r = peerEl.getBoundingClientRect();
    this.stageCanvas.emitBurst(
      r.left - stageRect.left + r.width / 2,
      r.top - stageRect.top + r.height / 2,
      'arrival',
    );
  }

  private mountShell(): void {
    this.container.innerHTML = `
      <div class="stage-hud-header" id="stage-hud-header"></div>
      <div class="room-banner-slot" id="room-banner-slot"></div>
      <div class="radar-stage" id="radar-stage">
        <canvas class="stage-canvas" id="stage-canvas" aria-hidden="true"></canvas>
        <svg class="patch-cable-layer" id="patch-cable-layer" aria-hidden="true"></svg>
        <div class="clipboard-armed-slot" id="clipboard-armed-slot" hidden></div>
        <div class="spatial-nodes" id="spatial-nodes"></div>
        <div class="empty-radar-slot" id="empty-radar-slot"></div>
        <div class="radar-footer-tip">
          <span>拖入文件或悬停终端按 Ctrl+V 粘贴文件/图片直传</span>
          <span>端到端 DTLS 4 通道直连</span>
        </div>
      </div>
    `;

    this.hudHeaderEl = this.container.querySelector('#stage-hud-header')!;
    this.roomBannerSlot = this.container.querySelector('#room-banner-slot')!;
    this.stageEl = this.container.querySelector('#radar-stage')!;
    this.armedSlotEl = this.container.querySelector('#clipboard-armed-slot')!;
    this.nodesLayerEl = this.container.querySelector('#spatial-nodes')!;
    this.emptySlotEl = this.container.querySelector('#empty-radar-slot')!;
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
    this.renderPeers();
  }

  private renderRoomAndHeader(): void {
    const isPrivate = this.currentRoom !== 'lobby';
    this.hudHeaderEl.innerHTML = `
      <div>
        <h1 class="panel-title">${isPrivate ? '私密房间设备' : '局域网在线终端'}</h1>
        <p class="panel-subtitle tabular">当前发现 ${this.peers.length} 台其他设备，数据全程终端直传</p>
      </div>
    `;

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

  private renderPeers(): void {
    const isPrivate = this.currentRoom !== 'lobby';

    if (this.peers.length === 0) {
      this.emptySlotEl.hidden = false;
      this.emptySlotEl.innerHTML = `
        <div class="empty-radar">
          <div class="empty-radar-icon">
            ${renderDeviceMascotSvg('laptop', 'idle-radar', 44)}
          </div>
          <h2 class="empty-radar-title">${isPrivate ? '正在等待好友加入房间' : '正在扫描同一局域网下的在线终端'}</h2>
          <p class="panel-subtitle">让另一台电脑或手机打开本页，即可点对点直传任意大文件、文件夹与消息。</p>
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

    this.nodesLayerEl.innerHTML = `${cardsHtml}<div class="self-beacon-slot" id="self-beacon-slot"></div>`;
    this.renderSelfBeacon();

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
      ? '直连就绪'
      : state === 'connecting'
        ? '握手直连中'
        : state === 'reconnecting'
          ? '重连中'
          : state === 'failed'
            ? '直连受阻'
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

  private getPeerActiveTransfer(peerId: string): { transferring: boolean; progress: number } {
    const relevant = this.transfers.filter(
      (t) => t.peerId === peerId && (t.status === 'transferring' || t.status === 'verifying' || t.status === 'paused'),
    );
    if (relevant.length === 0) return { transferring: false, progress: 0 };

    let total = 0;
    let done = 0;
    let transferring = false;
    for (const t of relevant) {
      total += t.totalBytes;
      done += t.bytesTransferred;
      if (t.status === 'transferring' || t.status === 'verifying') transferring = true;
    }
    const progress = total > 0 ? Math.min(1, done / total) : 0;
    return { transferring, progress };
  }

  private updatePeerTransferRings(): boolean {
    let stateChanged = false;
    const circumference = 2 * Math.PI * 28;
    for (const card of this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card')) {
      const peerId = card.dataset.peerId;
      if (!peerId) continue;
      const { transferring, progress } = this.getPeerActiveTransfer(peerId);
      const nextFlag = transferring ? 'true' : 'false';
      if (card.dataset.transferring !== nextFlag) {
        card.dataset.transferring = nextFlag;
        stateChanged = true;
      }
      const fill = card.querySelector<SVGCircleElement>('.peer-ring-fill');
      if (fill) {
        const activeProgress = transferring || progress > 0 ? Math.max(0.04, progress) : 0;
        fill.style.strokeDasharray = `${circumference}`;
        fill.style.strokeDashoffset = `${circumference * (1 - activeProgress)}`;
      }
    }
    return stateChanged;
  }

  private updateSpatialLayout(): void {
    const nodesRect = this.nodesLayerEl.getBoundingClientRect();
    const w = nodesRect.width;
    const h = nodesRect.height;
    if (w <= 0 || h <= 0) return;

    const cards = Array.from(this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card'));
    const selfSlot = this.nodesLayerEl.querySelector<HTMLElement>('.self-beacon-slot');

    // In tactile theme OR when peer count exceeds spatial budget, switch to responsive deck positioning
    const useDeckFlow = this.theme === 'tactile' || cards.length > 8;
    this.nodesLayerEl.dataset.layout = useDeckFlow ? 'deck' : 'spatial';

    if (useDeckFlow) {
      for (const card of cards) {
        card.style.removeProperty('left');
        card.style.removeProperty('top');
      }
      if (selfSlot) {
        selfSlot.style.removeProperty('left');
        selfSlot.style.removeProperty('top');
      }
      requestAnimationFrame(() => this.syncGeometryToCanvasAndSvg());
      return;
    }

    const isCompact = w < 520;
    const cardHalfW = isCompact ? 62 : 76;
    const cardHalfH = isCompact ? 64 : 74;

    if (this.theme === 'radar') {
      // Polar radar scope centered on self beacon
      const cx = w / 2;
      const cy = this.peers.length === 0 ? h * 0.56 : h * 0.5;
      if (selfSlot) {
        selfSlot.style.left = `${cx}px`;
        selfSlot.style.top = `${cy}px`;
      }

      const maxSafeRx = Math.max(72, w / 2 - cardHalfW - 14);
      const maxSafeRy = Math.max(88, h / 2 - cardHalfH - 14);
      const count = cards.length;
      cards.forEach((card, idx) => {
        // Place symmetrically starting at 12 o'clock (-PI/2) with clear clearance around self center
        const angle = -Math.PI / 2 + (idx * (Math.PI * 2)) / Math.max(1, count);
        const tierFactor = count <= 4 ? 0.92 : idx % 2 === 0 ? 0.94 : 0.72;
        const rx = Math.min(maxSafeRx, Math.max(92, w * 0.36)) * tierFactor;
        const ry = Math.min(maxSafeRy, Math.max(isCompact ? 112 : 132, h * 0.38)) * tierFactor;
        const x = clamp(cx + Math.cos(angle) * rx, cardHalfW + 10, w - cardHalfW - 10);
        const y = clamp(cy + Math.sin(angle) * ry, cardHalfH + 12, h - cardHalfH - 12);
        card.style.left = `${x}px`;
        card.style.top = `${y}px`;
      });
    } else {
      // Orbit theme: Self lighthouse beacon anchored near bottom-center; peers fan symmetrically above
      const cx = w / 2;
      const selfY = h - (isCompact ? 54 : 62);
      if (selfSlot) {
        selfSlot.style.left = `${cx}px`;
        selfSlot.style.top = `${selfY}px`;
      }

      const count = cards.length;
      const safeTop = cardHalfH + 18;
      const safeBottom = Math.max(safeTop + 40, selfY - cardHalfH - 58);

      cards.forEach((card, idx) => {
        if (count === 1) {
          card.style.left = `${cx}px`;
          card.style.top = `${clamp(h * 0.38, safeTop, safeBottom)}px`;
          return;
        }
        const rowSize = isCompact ? Math.min(2, count) : Math.min(4, count);
        const row = Math.floor(idx / rowSize);
        const col = idx % rowSize;
        const itemsInRow = Math.min(rowSize, count - row * rowSize);
        const t = itemsInRow === 1 ? 0.5 : col / (itemsInRow - 1);
        const angleSpread = itemsInRow === 2 ? 0.44 : itemsInRow === 3 ? 0.64 : 0.78;
        // Centered around theta = 0 (directly above self beacon)
        const theta = (t - 0.5) * Math.PI * angleSpread;

        const maxSpanX = Math.max(96, w / 2 - cardHalfW - 18);
        const arcSpanX = Math.min(maxSpanX, Math.max(150, itemsInRow * (isCompact ? 82 : 112)));
        const arcRadiusY = clamp((selfY - safeTop) * (row === 0 ? 0.72 : 0.44), 110, 260);
        const x = clamp(cx + Math.sin(theta) * arcSpanX, cardHalfW + 10, w - cardHalfW - 10);
        const y = clamp(selfY - Math.cos(theta) * arcRadiusY - row * 22, safeTop, safeBottom);
        card.style.left = `${x}px`;
        card.style.top = `${y}px`;
      });
    }

    requestAnimationFrame(() => this.syncGeometryToCanvasAndSvg());
  }

  private syncGeometryToCanvasAndSvg(): void {
    const stageRect = this.stageEl.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) return;

    const selfEl = this.nodesLayerEl.querySelector<HTMLElement>('.self-beacon');
    const selfAnchor = { x: stageRect.width / 2, y: stageRect.height * 0.82 };
    let selfTopY = selfAnchor.y - 16;
    if (selfEl) {
      const r = selfEl.getBoundingClientRect();
      if (r.width > 0) {
        selfAnchor.x = r.left - stageRect.left + r.width / 2;
        selfAnchor.y = r.top - stageRect.top + r.height / 2;
        selfTopY = r.top - stageRect.top;
      }
    }

    const peerAnchors = Array.from(this.nodesLayerEl.querySelectorAll<HTMLElement>('.peer-card'))
      .map((card) => {
        const id = card.dataset.peerId || '';
        const r = card.getBoundingClientRect();
        const rtc = this.rtcSnapshots.get(id)?.state ?? 'idle';
        const transfer = this.getPeerActiveTransfer(id);
        return {
          id,
          x: r.left - stageRect.left + r.width / 2,
          y: r.top - stageRect.top + r.height / 2,
          jackY: r.bottom - stageRect.top,
          selected: id === this.selectedPeerId,
          connected: rtc === 'connected',
          transferring: transfer.transferring,
          progress: transfer.progress,
        };
      });

    this.stageCanvas.setGeometry(selfAnchor, peerAnchors);
    this.renderPatchCables(selfAnchor.x, selfTopY, peerAnchors);
  }

  private renderPatchCables(
    selfX: number,
    selfTopY: number,
    peers: Array<{ id: string; x: number; y: number; jackY: number; selected: boolean; connected: boolean; transferring: boolean }>,
  ): void {
    if (this.theme !== 'tactile') {
      if (this.patchSvgEl.innerHTML !== '') {
        this.patchSvgEl.innerHTML = '';
      }
      return;
    }

    const stageRect = this.stageEl.getBoundingClientRect();
    this.patchSvgEl.setAttribute('viewBox', `0 0 ${stageRect.width} ${stageRect.height}`);

    const cables = peers
      .filter((p) => p.connected || p.selected || p.transferring)
      .map((p) => {
        const startX = p.x;
        const startY = p.jackY;
        const endX = selfX;
        const endY = selfTopY;
        const dy = Math.max(24, endY - startY);
        const sag = Math.min(72, dy * 0.55);
        const cp1x = startX;
        const cp1y = startY + sag;
        const cp2x = endX;
        const cp2y = endY - sag * 0.55;
        const d = `M ${startX} ${startY} C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${endX} ${endY}`;
        const cls = p.transferring ? 'is-active' : p.selected ? 'is-selected' : 'is-linked';
        return `
          <path class="patch-cable-shadow" d="${d}" />
          <path class="patch-cable ${cls}" d="${d}" />
        `;
      })
      .join('');

    this.patchSvgEl.innerHTML = cables;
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
