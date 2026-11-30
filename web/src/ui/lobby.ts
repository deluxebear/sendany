import type { PeerConnectionSnapshot } from '../net/rtc';
import { DEVICE_TYPE_LABELS, type PeerInfo } from '../net/signaling';
import { collectFromDataTransfer, type CollectedSelection } from '../transfer/folder-reader';
import { pickAvatarPalette, renderDeviceMascotSvg } from './icons';

export interface LobbyCallbacks {
  onSelectPeer: (peerId: string) => void;
  onDropFilesOnPeer: (peerId: string, selection: CollectedSelection, targetEl: HTMLElement) => void;
  onOpenRoomQr: () => void;
  onLeaveRoom: () => void;
}

export class LobbyView {
  private peers: PeerInfo[] = [];
  private selectedPeerId: string | null = null;
  private currentRoom = 'lobby';
  private knownPeerIds = new Set<string>();
  private readonly rtcSnapshots = new Map<string, PeerConnectionSnapshot>();

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: LobbyCallbacks,
  ) {}

  setRoom(room: string): void {
    this.currentRoom = room || 'lobby';
    this.render();
  }

  setPeers(peers: PeerInfo[]): void {
    this.peers = peers;
    this.render();
  }

  setSelectedPeer(peerId: string | null): void {
    this.selectedPeerId = peerId;
    this.render();
  }

  setRtcSnapshot(snap: PeerConnectionSnapshot): void {
    this.rtcSnapshots.set(snap.peerId, snap);
    this.render();
  }

  getPeerCardElement(peerId: string): HTMLElement | null {
    return this.container.querySelector<HTMLElement>(`.peer-card[data-peer-id="${CSS.escape(peerId)}"]`);
  }

  render(): void {
    const isPrivate = this.currentRoom !== 'lobby';

    const roomBannerHtml = isPrivate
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

    let stageInner = '';
    if (this.peers.length === 0) {
      stageInner = `
        <div class="radar-ring-pulse" aria-hidden="true"></div>
        <div class="empty-radar">
          <div style="width:4rem;height:4rem;border-radius:1.25rem;background:var(--bg-soft);display:grid;place-items:center;">
            ${renderDeviceMascotSvg('laptop', 'idle-radar')}
          </div>
          <h2 class="empty-radar-title">${isPrivate ? '正在等待好友加入房间' : '正在寻找同一局域网下的其他终端'}</h2>
          <p class="panel-subtitle">让另一台电脑或手机打开本页，即可直接点对点传文件与消息。</p>
          <button type="button" class="btn btn-soft" data-action="show-qr">扫码快速打开</button>
        </div>
      `;
    } else {
      const cards = this.peers
        .map((peer) => {
          const palette = pickAvatarPalette(peer.id);
          const typeLabel = DEVICE_TYPE_LABELS[peer.deviceType] || '设备';
          const rtc = this.rtcSnapshots.get(peer.id);
          const state = rtc?.state ?? 'idle';
          const statusLabel =
            state === 'connected'
              ? '直连就绪'
              : state === 'connecting'
                ? '握手直连中'
                : state === 'reconnecting'
                  ? '重连中'
                  : state === 'failed'
                    ? '直连受阻'
                    : '点击开启对话';
          const isNew = !this.knownPeerIds.has(peer.id);
          this.knownPeerIds.add(peer.id);
          const selected = peer.id === this.selectedPeerId;

          return `
            <button
              type="button"
              class="peer-card ${isNew ? 'is-entering' : ''}"
              data-peer-id="${escapeHtml(peer.id)}"
              aria-pressed="${selected ? 'true' : 'false'}"
            >
              <span class="peer-avatar" style="background-color:${palette.bg};">
                ${renderDeviceMascotSvg(peer.deviceType, peer.id)}
              </span>
              <span class="peer-name">${escapeHtml(peer.name)}</span>
              <span class="peer-type-line">${escapeHtml(typeLabel)}</span>
              <span class="peer-status-line">
                <span class="status-dot" data-state="${state}" aria-hidden="true"></span>
                <span>${statusLabel}</span>
              </span>
            </button>
          `;
        })
        .join('');

      stageInner = `<div class="radar-ring-pulse" aria-hidden="true"></div><div class="peer-grid">${cards}</div>`;
    }

    this.container.innerHTML = `
      <div class="panel-heading-row">
        <div>
          <h1 class="panel-title">${isPrivate ? '私密房间设备' : '局域网在线终端'}</h1>
          <p class="panel-subtitle tabular">当前发现 ${this.peers.length} 台其他设备，数据全程终端直传</p>
        </div>
      </div>
      ${roomBannerHtml}
      <div class="radar-stage">
        ${stageInner}
        <div class="radar-footer-tip">
          <span>可将文件或文件夹直接拖到任意对方终端头像上发送</span>
          <span>端到端 DTLS 直连</span>
        </div>
      </div>
    `;

    this.container.querySelector('[data-action="show-qr"]')?.addEventListener('click', () => {
      this.callbacks.onOpenRoomQr();
    });
    this.container.querySelector('[data-action="leave-room"]')?.addEventListener('click', () => {
      this.callbacks.onLeaveRoom();
    });

    for (const card of this.container.querySelectorAll<HTMLButtonElement>('.peer-card')) {
      const peerId = card.dataset.peerId;
      if (!peerId) continue;

      card.addEventListener('click', () => {
        this.callbacks.onSelectPeer(peerId);
      });

      card.addEventListener('dragover', (e) => {
        e.preventDefault();
        card.classList.add('is-drop-target');
      });

      card.addEventListener('dragleave', () => {
        card.classList.remove('is-drop-target');
      });

      card.addEventListener('drop', async (e) => {
        e.preventDefault();
        card.classList.remove('is-drop-target');
        if (!e.dataTransfer) return;
        const selection = await collectFromDataTransfer(e.dataTransfer);
        if (selection.files.length > 0) {
          this.callbacks.onDropFilesOnPeer(peerId, selection, card);
        }
      });
    }
  }
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
