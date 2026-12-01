import type { PeerConnectionSnapshot } from '../net/rtc';
import { DEVICE_TYPE_LABELS, type PeerInfo } from '../net/signaling';
import {
  collectFromClipboardData,
  collectFromDataTransfer,
  collectFromFileList,
  type CollectedSelection,
  type OutgoingFileItem,
} from '../transfer/folder-reader';
import {
  formatBytes,
  type TransferProgressSnapshot,
  type TransportMode,
} from '../transfer/protocol';
import { triggerBrowserDownload } from '../transfer/receiver';
import {
  burstVerificationConfetti,
  launchPaperPlane,
  launchWingedParcel,
} from './animations';
import {
  classifyFileType,
  pickAvatarPalette,
  renderDeviceMascotSvg,
  renderFileTypeIconSvg,
  renderVerifiedCheckSvg,
  renderWingedParcelSvg,
} from './icons';
import { escapeHtml } from './lobby';
import type { ColorScheme } from './theme';
import { ThroughputWaveform } from './waveform';

export interface ChatMessageItem {
  id: string;
  peerId: string;
  fromSelf: boolean;
  text: string;
  sentAt: number;
  isNew?: boolean;
}

export interface SessionCallbacks {
  onBackMobile: () => void;
  onRetryConnect: (peerId: string) => void;
  onSendSelection: (peerId: string, selection: CollectedSelection, anchorEl: HTMLElement | null) => void;
  onSendText: (peerId: string, text: string) => void;
  onAcceptTransfer: (transferId: string, mode?: TransportMode) => void;
  onRejectTransfer: (transferId: string) => void;
  onPauseTransfer: (transferId: string, direction: 'send' | 'receive') => void;
  onResumeTransfer: (transferId: string, direction: 'send' | 'receive') => void;
  onCancelTransfer: (transferId: string, direction: 'send' | 'receive') => void;
  onCopySuccess: () => void;
  onTransferCompleted?: (peerId: string, transferId: string) => void;
  getPeerTargetElement: (peerId: string) => HTMLElement | null;
  onClearChat?: (peerId: string) => void;
  onPreviewImage?: (url: string, title: string) => void;
  getDraft?: (peerId: string) => string;
  onDraftChange?: (peerId: string, text: string) => void;
}

export class SessionView {
  private activePeer: PeerInfo | null = null;
  private rtcSnapshot: PeerConnectionSnapshot | null = null;
  private transfers: TransferProgressSnapshot[] = [];
  private messages: ChatMessageItem[] = [];
  private celebratedIds = new Set<string>();
  private renderedStructurePeerId: string | null = null;
  private lastTransferStructureSig = '';
  private lastChatRenderSig = '';
  private readonly waveform = new ThroughputWaveform();
  private pendingAttachments: Array<{ item: OutgoingFileItem; previewUrl: string | null }> = [];

  constructor(
    private readonly container: HTMLElement,
    private readonly callbacks: SessionCallbacks,
  ) {}

  get currentPeerId(): string | null {
    return this.activePeer?.id ?? null;
  }

  stagePastedFiles(selection: CollectedSelection): void {
    if (!this.activePeer || selection.files.length === 0) return;
    for (const item of selection.files) {
      const previewUrl = item.mime.startsWith('image/') ? URL.createObjectURL(item.file) : null;
      this.pendingAttachments.push({ item, previewUrl });
    }
    this.renderPendingAttachments();
    this.container.querySelector<HTMLTextAreaElement>('#chat-input')?.focus();
  }

  private clearPendingAttachments(): void {
    for (const att of this.pendingAttachments) {
      if (att.previewUrl) URL.revokeObjectURL(att.previewUrl);
    }
    this.pendingAttachments = [];
    this.renderPendingAttachments();
  }

  setAppearance(scheme: ColorScheme): void {
    this.waveform.setAppearance(scheme);
    this.updateTelemetryBar();
  }

  setSessionData(
    peer: PeerInfo | null,
    rtc: PeerConnectionSnapshot | null,
    transfers: TransferProgressSnapshot[],
    messages: ChatMessageItem[],
  ): void {
    const peerChanged = peer?.id !== this.renderedStructurePeerId;
    this.activePeer = peer;
    this.rtcSnapshot = rtc;
    this.transfers = transfers;
    this.messages = messages;

    if (!peer) {
      this.renderedStructurePeerId = null;
      this.lastTransferStructureSig = '';
      this.lastChatRenderSig = '';
      this.clearPendingAttachments();
      this.waveform.reset();
      this.renderPlaceholder();
      return;
    }

    if (peerChanged) {
      this.renderedStructurePeerId = peer.id;
      this.lastTransferStructureSig = '';
      this.lastChatRenderSig = '';
      this.clearPendingAttachments();
      this.waveform.reset();
      this.renderFullSession();
    } else {
      this.updateHeaderStatus();
      this.updateTelemetryBar();
      this.renderTransfers();
      this.renderMessages();
    }
  }

  private renderPlaceholder(): void {
    this.container.innerHTML = `
      <div class="session-placeholder">
        <div style="width:4.5rem;height:4.5rem;border-radius:1.4rem;background:var(--bg-soft);display:grid;place-items:center;">
          ${renderWingedParcelSvg(44)}
        </div>
        <h2 class="panel-title">选择一台在线设备开始直传</h2>
        <p class="panel-subtitle" style="max-width:42ch;">
          点击左侧任意设备即可建立 WebRTC 点对点直连，支持发送数 GB 大文件、完整文件夹以及即时文本消息。
        </p>
      </div>
    `;
  }

  private renderFullSession(): void {
    const peer = this.activePeer!;
    const palette = pickAvatarPalette(peer.id);

    this.container.innerHTML = `
      <div class="session-active">
        <header class="session-header">
          <div class="session-peer-meta">
            <button type="button" class="btn btn-soft btn-icon mobile-back-btn" id="mobile-back-btn" aria-label="收起会话面板并返回空间画布" title="收起会话">←</button>
            <span class="session-peer-avatar" style="background-color:${palette.bg};" title="${escapeHtml(DEVICE_TYPE_LABELS[peer.deviceType] || '设备')}">
              ${renderDeviceMascotSvg(peer.deviceType, peer.id)}
            </span>
            <div class="session-peer-titles">
              <h2 class="session-peer-name">${escapeHtml(peer.name)}</h2>
              <div class="peer-status-line" id="session-rtc-status"></div>
            </div>
          </div>
          <div class="session-actions">
            <input type="file" id="pick-files-input" multiple class="visually-hidden" tabindex="-1" />
            <input type="file" id="pick-folder-input" webkitdirectory directory multiple class="visually-hidden" tabindex="-1" />
            <button type="button" class="btn btn-primary" id="btn-pick-files">发文件</button>
            <button type="button" class="btn btn-soft" id="btn-pick-folder">发文件夹</button>
          </div>
        </header>

        <div class="session-telemetry-bar" id="session-telemetry-bar" hidden>
          <div class="telemetry-stats">
            <span class="telemetry-live tabular" id="waveform-speed">0 B/s</span>
            <span class="telemetry-peak tabular" id="waveform-peak">峰值 0 B/s</span>
            <span class="telemetry-channels" id="telemetry-channels" title="4 路并发 WebRTC DataChannel">
              <i></i><i></i><i></i><i></i>
            </span>
          </div>
          <canvas class="waveform-canvas" id="waveform-canvas" height="44" aria-hidden="true"></canvas>
        </div>

        <div class="diagnostic-banner" id="session-diagnostic" hidden></div>

        <div class="drop-zone" id="session-drop-zone">
          <div class="transfer-list" id="transfer-list" aria-live="polite"></div>
          <div class="chat-feed" id="chat-feed"></div>
        </div>

        <div class="composer-shell">
          <div class="composer-attachments" id="composer-attachments" hidden></div>
          <form class="chat-composer" id="chat-form">
            <label for="chat-input" class="visually-hidden">输入要发送的文本消息</label>
            <textarea
              id="chat-input"
              class="chat-textarea"
              rows="1"
              placeholder="输入消息，或粘贴图片/文件（Enter 发送）"
            ></textarea>
            <button type="submit" class="btn btn-primary" id="chat-send-btn">发送</button>
          </form>
        </div>
      </div>
    `;

    const backBtn = this.container.querySelector<HTMLButtonElement>('#mobile-back-btn');
    backBtn?.addEventListener('click', () => this.callbacks.onBackMobile());

    const fileInput = this.container.querySelector<HTMLInputElement>('#pick-files-input')!;
    const folderInput = this.container.querySelector<HTMLInputElement>('#pick-folder-input')!;
    const btnFiles = this.container.querySelector<HTMLButtonElement>('#btn-pick-files')!;
    const btnFolder = this.container.querySelector<HTMLButtonElement>('#btn-pick-folder')!;

    btnFiles.addEventListener('click', async () => {
      const pickerWindow = window as unknown as {
        showOpenFilePicker?: (opts?: { multiple?: boolean }) => Promise<Array<{ getFile(): Promise<File> }>>;
      };
      if (typeof pickerWindow.showOpenFilePicker === 'function') {
        try {
          const handles = await pickerWindow.showOpenFilePicker({ multiple: true });
          const files = await Promise.all(handles.map((handle) => handle.getFile()));
          if (files.length > 0 && this.activePeer) {
            const selection = collectFromFileList(files);
            this.callbacks.onSendSelection(this.activePeer.id, selection, btnFiles);
            launchWingedParcel(btnFiles, this.callbacks.getPeerTargetElement(this.activePeer.id));
          }
          return;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            return;
          }
        }
      }
      fileInput.click();
    });
    btnFolder.addEventListener('click', () => folderInput.click());

    fileInput.addEventListener('change', () => {
      if (fileInput.files && fileInput.files.length > 0 && this.activePeer) {
        const selection = collectFromFileList(fileInput.files);
        this.callbacks.onSendSelection(this.activePeer.id, selection, btnFiles);
        launchWingedParcel(btnFiles, this.callbacks.getPeerTargetElement(this.activePeer.id));
        fileInput.value = '';
      }
    });

    folderInput.addEventListener('change', () => {
      if (folderInput.files && folderInput.files.length > 0 && this.activePeer) {
        const selection = collectFromFileList(folderInput.files);
        this.callbacks.onSendSelection(this.activePeer.id, selection, btnFolder);
        launchWingedParcel(btnFolder, this.callbacks.getPeerTargetElement(this.activePeer.id));
        folderInput.value = '';
      }
    });

    const dropZone = this.container.querySelector<HTMLElement>('#session-drop-zone')!;
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('is-drag-active');
    });
    dropZone.addEventListener('dragleave', (e) => {
      if (e.relatedTarget === null || !dropZone.contains(e.relatedTarget as Node)) {
        dropZone.classList.remove('is-drag-active');
      }
    });
    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropZone.classList.remove('is-drag-active');
      if (!e.dataTransfer || !this.activePeer) return;
      const selection = await collectFromDataTransfer(e.dataTransfer);
      if (selection.files.length > 0) {
        this.callbacks.onSendSelection(this.activePeer.id, selection, dropZone);
        launchWingedParcel(dropZone, this.callbacks.getPeerTargetElement(this.activePeer.id));
      }
    });

    // IME-safe Enter-to-submit (modern-web-guidance: ime-safe-enter-submit)
    const chatForm = this.container.querySelector<HTMLFormElement>('#chat-form')!;
    const chatInput = this.container.querySelector<HTMLTextAreaElement>('#chat-input')!;
    const sendBtn = this.container.querySelector<HTMLButtonElement>('#chat-send-btn')!;

    const savedDraft = this.callbacks.getDraft?.(peer.id) ?? '';
    if (savedDraft) {
      chatInput.value = savedDraft;
      chatInput.style.height = 'auto';
      chatInput.style.height = `${Math.min(chatInput.scrollHeight, 120)}px`;
    }

    chatInput.addEventListener('input', () => {
      chatInput.style.height = 'auto';
      chatInput.style.height = `${Math.min(chatInput.scrollHeight, 120)}px`;
      if (this.activePeer) {
        this.callbacks.onDraftChange?.(this.activePeer.id, chatInput.value);
      }
    });

    chatInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        // Block premature submission while IME is composing (including Safari keyCode 229 fallback)
        if (event.isComposing || event.keyCode === 229) {
          return;
        }
        chatForm.requestSubmit();
      }
    });

    chatInput.addEventListener('paste', (event) => {
      const selection = collectFromClipboardData(event.clipboardData);
      if (selection.files.length > 0) {
        event.preventDefault();
        this.stagePastedFiles(selection);
      }
    });

    chatForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!this.activePeer) return;
      const text = chatInput.value.trim();
      const hasFiles = this.pendingAttachments.length > 0;
      if (!text && !hasFiles) return;

      const targetEl =
        this.callbacks.getPeerTargetElement(this.activePeer.id) ??
        this.container.querySelector('.session-peer-avatar');

      if (hasFiles) {
        const files = this.pendingAttachments.map((a) => a.item);
        this.clearPendingAttachments();
        this.callbacks.onSendSelection(
          this.activePeer.id,
          { files, isFolder: false },
          sendBtn,
        );
        launchWingedParcel(sendBtn, targetEl);
      }

      if (text) {
        this.callbacks.onSendText(this.activePeer.id, text);
        launchPaperPlane(sendBtn, targetEl);
        chatInput.value = '';
        chatInput.style.height = 'auto';
        this.callbacks.onDraftChange?.(this.activePeer.id, '');
      }
    });

    this.updateHeaderStatus();
    this.updateTelemetryBar();
    this.renderPendingAttachments();
    this.renderTransfers();
    this.renderMessages();
  }

  private renderPendingAttachments(): void {
    const tray = this.container.querySelector<HTMLElement>('#composer-attachments');
    if (!tray) return;

    if (this.pendingAttachments.length === 0) {
      tray.hidden = true;
      tray.innerHTML = '';
      return;
    }

    tray.hidden = false;
    tray.innerHTML = this.pendingAttachments
      .map((att, idx) => {
        const thumb = att.previewUrl
          ? `<img class="att-thumb" src="${att.previewUrl}" alt="" />`
          : `<span class="att-file-badge" aria-hidden="true">${renderFileTypeIconSvg(att.item.name, att.item.mime, false, 24)}</span>`;
        return `
          <div class="att-chip">
            ${thumb}
            <div class="att-meta">
              <span class="att-name">${escapeHtml(att.item.name)}</span>
              <span class="att-size tabular">${formatBytes(att.item.size)}</span>
            </div>
            <button type="button" class="att-remove-btn" data-remove-att="${idx}" aria-label="移除 ${escapeHtml(att.item.name)}">×</button>
          </div>
        `;
      })
      .join('');

    tray.querySelectorAll<HTMLButtonElement>('[data-remove-att]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.removeAtt);
        const removed = this.pendingAttachments.splice(idx, 1);
        if (removed[0]?.previewUrl) URL.revokeObjectURL(removed[0].previewUrl);
        this.renderPendingAttachments();
      });
    });
  }

  private updateTelemetryBar(): void {
    const bar = this.container.querySelector<HTMLElement>('#session-telemetry-bar');
    const canvas = this.container.querySelector<HTMLCanvasElement>('#waveform-canvas');
    const speedEl = this.container.querySelector<HTMLElement>('#waveform-speed');
    const peakEl = this.container.querySelector<HTMLElement>('#waveform-peak');
    const channelsEl = this.container.querySelector<HTMLElement>('#telemetry-channels');
    if (!bar || !canvas || !speedEl || !peakEl || !channelsEl) return;

    const active = this.transfers.filter((t) => t.status === 'transferring' || t.status === 'verifying');
    const hasCompleted = this.transfers.some((t) => t.status === 'completed');

    if (active.length === 0 && !hasCompleted) {
      bar.hidden = true;
      return;
    }

    bar.hidden = false;
    const totalSpeed = active.reduce((sum, t) => sum + (t.speedBps || 0), 0);
    if (active.length > 0) {
      this.waveform.pushSample(totalSpeed);
    }

    const latestMode = (active[active.length - 1] ?? this.transfers[this.transfers.length - 1])?.transportMode ?? 'webrtc';
    const isLan = latestMode === 'lan-stream';
    speedEl.textContent = active.length > 0 ? `${formatBytes(totalSpeed)}/s` : '直传校验完成';
    peakEl.textContent = `峰值 ${formatBytes(this.waveform.getPeakBps())}/s`;
    channelsEl.dataset.active = active.length > 0 ? 'true' : 'false';
    if (channelsEl.dataset.mode !== latestMode) {
      channelsEl.dataset.mode = latestMode;
      channelsEl.title = isLan ? '局域网高速中转（中转服务器 HTTPS 内存零落盘流式管道）' : '4 路并发 WebRTC DataChannel';
      channelsEl.innerHTML = isLan
        ? '<span class="telemetry-lan-tag">⚡ LAN 中转</span>'
        : '<i></i><i></i><i></i><i></i>';
    }
    this.waveform.draw(canvas);
  }

  private updateHeaderStatus(): void {
    const nameEl = this.container.querySelector<HTMLElement>('.session-peer-name');
    const statusEl = this.container.querySelector<HTMLElement>('#session-rtc-status');
    const diagEl = this.container.querySelector<HTMLElement>('#session-diagnostic');
    if (!statusEl || !this.activePeer) return;

    if (nameEl) {
      nameEl.textContent = this.activePeer.name;
    }

    const typeLabel = DEVICE_TYPE_LABELS[this.activePeer.deviceType] || '设备';
    const state = this.rtcSnapshot?.state ?? 'idle';
    const label =
      state === 'connected'
        ? '已建立 P2P 直连'
        : state === 'connecting'
          ? '正在建立局域网直连...'
          : state === 'reconnecting'
            ? '网络波动，正在尝试直连重连...'
            : state === 'failed'
              ? '直连失败'
              : '准备连接';

    statusEl.title =
      state === 'connected'
        ? `${typeLabel} · DTLS 端到端加密信令通道已就绪`
        : `${typeLabel} · ${label}`;
    statusEl.innerHTML = `<span class="status-dot" data-state="${state}" aria-hidden="true"></span><span class="peer-status-text">${escapeHtml(label)}</span>`;

    if (diagEl) {
      if (state === 'failed' && this.rtcSnapshot?.diagnostic) {
        diagEl.hidden = false;
        diagEl.innerHTML = `
          <span>${escapeHtml(this.rtcSnapshot.diagnostic)}</span>
          <button type="button" class="btn btn-soft" id="btn-retry-rtc">重试直连</button>
        `;
        diagEl.querySelector('#btn-retry-rtc')?.addEventListener('click', () => {
          if (this.activePeer) this.callbacks.onRetryConnect(this.activePeer.id);
        });
      } else {
        diagEl.hidden = true;
        diagEl.innerHTML = '';
      }
    }
  }

  private renderTransfers(): void {
    const listEl = this.container.querySelector<HTMLElement>('#transfer-list');
    if (!listEl) return;

    if (this.transfers.length === 0) {
      this.lastTransferStructureSig = '';
      listEl.innerHTML = '';
      return;
    }

    const structureSig = this.transfers
      .map(
        (t) =>
          `${t.transferId}:${t.status}:${t.direction}:${t.transportMode ?? 'webrtc'}:${t.canPause !== false ? 1 : 0}:${Boolean(t.downloadFile)}:${Boolean(t.previewUrl)}:${Boolean(t.isHistory)}`,
      )
      .join('|');

    if (structureSig === this.lastTransferStructureSig) {
      // Fast in-place update: avoids tearing down DOM & listeners 4x/sec during 100+ MB/s transfers.
      for (const t of this.transfers) {
        const row = listEl.querySelector<HTMLElement>(`.transfer-row[data-tid="${CSS.escape(t.transferId)}"]`);
        if (!row) continue;
        const pct =
          t.totalBytes > 0 ? Math.min(100, Math.round((t.bytesTransferred / t.totalBytes) * 100)) : 100;
        const metaEl = row.querySelector<HTMLElement>('.transfer-meta');
        if (metaEl) {
          metaEl.textContent = this.formatTransferMetaLine(t, pct);
        }
        const trackEl = row.querySelector<HTMLElement>('.progress-track');
        if (trackEl) {
          trackEl.setAttribute('aria-valuenow', String(pct));
        }
        const fillEl = row.querySelector<HTMLElement>('.progress-fill');
        if (fillEl) {
          fillEl.style.width = `${pct}%`;
        }
      }
      return;
    }
    this.lastTransferStructureSig = structureSig;

    listEl.innerHTML = this.transfers
      .map((t) => {
        const pct =
          t.totalBytes > 0 ? Math.min(100, Math.round((t.bytesTransferred / t.totalBytes) * 100)) : 100;
        const dirText = t.direction === 'send' ? '发送' : '接收';
        const metaLine = this.formatTransferMetaLine(t, pct);
        const showProgressBar =
          t.status === 'waiting_accept' ||
          t.status === 'transferring' ||
          t.status === 'paused' ||
          t.status === 'verifying';

        let buttons = '';
        if (t.status === 'waiting_accept' && t.direction === 'receive') {
          buttons = `
            <button type="button" class="btn btn-primary" data-tact="accept" data-tid="${escapeHtml(t.transferId)}">同意并保存</button>
            ${t.transportMode === 'lan-stream' ? `<button type="button" class="btn btn-soft" data-tact="accept-webrtc" data-tid="${escapeHtml(t.transferId)}">改用纯 P2P</button>` : ''}
            <button type="button" class="btn btn-danger-soft" data-tact="reject" data-tid="${escapeHtml(t.transferId)}">拒绝</button>
          `;
        } else if (t.status === 'transferring') {
          const pauseBtn =
            t.canPause !== false
              ? `<button type="button" class="btn btn-soft" data-tact="pause" data-tid="${escapeHtml(t.transferId)}" data-dir="${t.direction}">暂停</button>`
              : '';
          buttons = `
            ${pauseBtn}
            <button type="button" class="btn btn-danger-soft" data-tact="cancel" data-tid="${escapeHtml(t.transferId)}" data-dir="${t.direction}">取消</button>
          `;
        } else if (t.status === 'paused') {
          buttons = `
            <button type="button" class="btn btn-primary" data-tact="resume" data-tid="${escapeHtml(t.transferId)}" data-dir="${t.direction}">继续</button>
            <button type="button" class="btn btn-danger-soft" data-tact="cancel" data-tid="${escapeHtml(t.transferId)}" data-dir="${t.direction}">取消</button>
          `;
        } else if (t.status === 'waiting_accept' && t.direction === 'send') {
          buttons = `
            <button type="button" class="btn btn-danger-soft" data-tact="cancel" data-tid="${escapeHtml(t.transferId)}" data-dir="${t.direction}">撤回</button>
          `;
        } else if (t.status === 'completed' && t.direction === 'receive' && t.downloadFile) {
          buttons = `
            <button type="button" class="btn btn-ghost btn-icon transfer-redownload-btn" data-tact="save-again" data-tid="${escapeHtml(t.transferId)}" title="重新导出保存到本地" aria-label="重新导出保存">↓</button>
          `;
        }

        const courierHtml =
          t.status === 'transferring'
            ? `<span class="progress-courier" aria-hidden="true">${renderWingedParcelSvg(24)}</span>`
            : '';

        const verifiedBadge =
          t.status === 'completed' ? `<span aria-hidden="true">${renderVerifiedCheckSvg(20)}</span>` : '';

        const firstFile = t.files[0];
        const fileKind = classifyFileType(
          firstFile?.name ?? t.title,
          firstFile?.mime ?? '',
          t.isFolder || t.files.length > 1,
        );
        const countBadge =
          t.files.length > 1 ? `<span class="transfer-thumb-count">×${t.files.length}</span>` : '';
        const mediaHtml = t.previewUrl
          ? `<div class="transfer-media">
              <button
                type="button"
                class="transfer-thumb-btn"
                data-preview-url="${escapeHtml(t.previewUrl)}"
                data-preview-title="${escapeHtml(t.title)}"
                title="点击查看大图预览"
              >
                <img class="transfer-thumb" src="${escapeHtml(t.previewUrl)}" alt="${escapeHtml(t.title)}" />
                ${countBadge}
              </button>
            </div>`
          : `<div class="transfer-media">
              <span class="transfer-type-icon" data-kind="${fileKind}" aria-hidden="true">
                ${renderFileTypeIconSvg(firstFile?.name ?? t.title, firstFile?.mime ?? '', t.isFolder || t.files.length > 1, 28)}
              </span>
            </div>`;

        const progressHtml = showProgressBar
          ? `<div class="progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
              <div class="progress-fill" style="width:${pct}%">${courierHtml}</div>
            </div>`
          : '';

        return `
          <article class="transfer-row" data-tid="${escapeHtml(t.transferId)}" data-status="${t.status}">
            <div class="transfer-row-top">
              ${mediaHtml}
              <div class="transfer-file-info">
                <div class="transfer-file-title" style="display:flex;align-items:center;gap:0.4rem;">
                  ${verifiedBadge}
                  <span>${dirText}：${escapeHtml(t.title)}</span>
                </div>
                <div class="transfer-meta tabular">${escapeHtml(metaLine)}</div>
              </div>
              <div class="transfer-controls">${buttons}</div>
            </div>
            ${progressHtml}
          </article>
        `;
      })
      .join('');

    for (const t of this.transfers) {
      if (t.status === 'completed' && !t.isHistory && !this.celebratedIds.has(t.transferId)) {
        this.celebratedIds.add(t.transferId);
        const row = listEl.querySelector<HTMLElement>(`.transfer-row[data-tid="${CSS.escape(t.transferId)}"]`);
        if (row) {
          row.classList.add('is-celebrating');
          burstVerificationConfetti(row);
        }
        if (this.activePeer) {
          this.callbacks.onTransferCompleted?.(this.activePeer.id, t.transferId);
        }
      }
    }

    listEl.querySelectorAll<HTMLButtonElement>('[data-tact]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.tact;
        const tid = btn.dataset.tid;
        const dir = btn.dataset.dir as 'send' | 'receive' | undefined;
        if (!tid) return;
        if (act === 'accept') this.callbacks.onAcceptTransfer(tid);
        else if (act === 'accept-webrtc') this.callbacks.onAcceptTransfer(tid, 'webrtc');
        else if (act === 'reject') this.callbacks.onRejectTransfer(tid);
        else if (act === 'pause' && dir) this.callbacks.onPauseTransfer(tid, dir);
        else if (act === 'resume' && dir) this.callbacks.onResumeTransfer(tid, dir);
        else if (act === 'cancel' && dir) this.callbacks.onCancelTransfer(tid, dir);
        else if (act === 'save-again') {
          const item = this.transfers.find((x) => x.transferId === tid);
          if (item?.downloadFile) {
            triggerBrowserDownload(item.downloadFile, item.downloadFilename || 'download');
          }
        }
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('[data-preview-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const url = btn.dataset.previewUrl;
        const title = btn.dataset.previewTitle || '图片预览';
        if (url) {
          this.callbacks.onPreviewImage?.(url, title);
        }
      });
    });
  }

  private formatTransferModeTag(t: TransferProgressSnapshot): string {
    const base = t.transportMode === 'lan-stream' ? '⚡ 高速中转' : '🔗 纯 P2P';
    return t.status === 'waiting_accept' ? `提议 ${base}` : base;
  }

  private formatTransferMetaLine(t: TransferProgressSnapshot, pct: number): string {
    const modeTag = this.formatTransferModeTag(t);
    if (t.status === 'transferring') {
      return `${modeTag} · ${formatBytes(t.bytesTransferred)} / ${formatBytes(t.totalBytes)} (${pct}%)`;
    }
    const statusText = this.formatTransferStatusText(t);
    if (t.status === 'completed') {
      const timeSuffix = t.completedAt
        ? ` · ${new Date(t.completedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
        : '';
      return `${modeTag} · ${formatBytes(t.totalBytes)} · ${statusText}${timeSuffix}`;
    }
    return `${modeTag} · ${formatBytes(t.bytesTransferred)} / ${formatBytes(t.totalBytes)} (${pct}%) · ${statusText}`;
  }

  private formatTransferStatusText(t: TransferProgressSnapshot): string {
    return t.status === 'waiting_accept'
      ? t.direction === 'send'
        ? '等待对方同意接收'
        : '等待你点击同意保存'
      : t.status === 'transferring'
        ? '正在传输'
        : t.status === 'paused'
          ? '已暂停，可随时恢复'
          : t.status === 'verifying'
            ? '正在完成 SHA-256 校验'
            : t.status === 'completed'
              ? t.transportMode === 'lan-stream' && t.canPause === false
                ? (t.sinkSummary ? `${t.sinkSummary} · HTTPS 流式直下完成` : '已完成高速流式传输')
                : (t.sinkSummary ? `${t.sinkSummary} · SHA-256 校验通过` : '已完成且 SHA-256 校验通过')
              : t.status === 'rejected'
                ? '对方已拒绝接收'
                : t.status === 'cancelled'
                  ? '已取消'
                  : t.errorMessage || '传输异常';
  }

  private renderMessages(): void {
    const feedEl = this.container.querySelector<HTMLElement>('#chat-feed');
    if (!feedEl) return;

    const completedCount = this.transfers.filter((t) => t.status === 'completed').length;
    const lastMsg = this.messages[this.messages.length - 1];
    const chatSig = `${this.messages.length}:${lastMsg?.id ?? ''}:c${completedCount}:t${this.transfers.length > 0 ? 1 : 0}`;
    if (chatSig === this.lastChatRenderSig) {
      return;
    }
    this.lastChatRenderSig = chatSig;

    if (this.messages.length === 0 && this.transfers.length === 0) {
      feedEl.innerHTML = `
        <p class="panel-subtitle" style="text-align:center;padding:2.5rem 0;">
          拖入文件或发送第一条消息，数据将直接发往对方终端。
        </p>
      `;
      return;
    }

    const summaryParts: string[] = [];
    if (this.messages.length > 0) summaryParts.push(`${this.messages.length} 条消息`);
    if (completedCount > 0) summaryParts.push(`${completedCount} 次文件传输`);
    const historyHeaderHtml =
      summaryParts.length > 0
        ? `<div class="chat-history-bar">
            <span>已本地保存 ${summaryParts.join(' · ')}</span>
            <button type="button" class="chat-clear-btn" id="btn-clear-chat">清空记录</button>
          </div>`
        : '';

    feedEl.innerHTML =
      historyHeaderHtml +
      this.messages
        .map((m) => {
          const timeStr = new Date(m.sentAt).toLocaleTimeString('zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
          });
          const newClass = m.isNew ? 'is-new' : '';
          m.isNew = false;
          return `
            <div class="chat-bubble-row ${newClass}" data-self="${m.fromSelf}">
              <div class="chat-bubble">${escapeHtml(m.text)}</div>
              <div class="chat-meta-row">
                <button type="button" class="chat-copy-btn" data-copy-id="${escapeHtml(m.id)}">复制</button>
                <span class="chat-time tabular">${timeStr}</span>
              </div>
            </div>
          `;
        })
        .join('');

    feedEl.querySelector<HTMLButtonElement>('#btn-clear-chat')?.addEventListener('click', () => {
      if (this.activePeer) {
        this.callbacks.onClearChat?.(this.activePeer.id);
      }
    });

    feedEl.querySelectorAll<HTMLButtonElement>('[data-copy-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.copyId;
        const msg = this.messages.find((m) => m.id === id);
        if (!msg) return;
        try {
          await navigator.clipboard.writeText(msg.text);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = msg.text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        this.callbacks.onCopySuccess();
      });
    });

    const dropZone = this.container.querySelector<HTMLElement>('#session-drop-zone');
    if (dropZone) {
      dropZone.scrollTop = dropZone.scrollHeight;
    }
  }
}
