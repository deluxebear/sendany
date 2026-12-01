import type { PeerConnectionSnapshot } from '../net/rtc';
import { getDeviceTypeLabel, type PeerInfo } from '../net/signaling';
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
import { isIosStandalonePwa, saveReceivedFile } from '../transfer/receiver';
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
import { getTimeLocale, isEn, t } from './i18n';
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

  rerenderForLocale(): void {
    this.lastTransferStructureSig = '';
    this.lastChatRenderSig = '';
    if (!this.activePeer) {
      this.renderPlaceholder();
      return;
    }
    const existingInput = this.container.querySelector<HTMLTextAreaElement>('#chat-input')?.value ?? '';
    const savedAttachments = [...this.pendingAttachments];
    this.pendingAttachments = [];
    this.renderFullSession();
    this.pendingAttachments = savedAttachments;
    this.renderPendingAttachments();
    if (existingInput) {
      const nextInput = this.container.querySelector<HTMLTextAreaElement>('#chat-input');
      if (nextInput) {
        nextInput.value = existingInput;
        nextInput.style.height = 'auto';
        nextInput.style.height = `${Math.min(nextInput.scrollHeight, 120)}px`;
      }
    }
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
        <h2 class="panel-title">${t('选择一台在线设备开始直传', 'Select an online peer to transfer')}</h2>
        <p class="panel-subtitle" style="max-width:42ch;">
          ${t(
            '点击左侧任意设备即可建立 WebRTC 点对点直连，支持发送数 GB 大文件、完整文件夹以及即时文本消息。',
            'Click any device on the left to connect and send multi-GB files, whole folders, or instant messages.',
          )}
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
            <button type="button" class="btn btn-soft btn-icon mobile-back-btn" id="mobile-back-btn" aria-label="${t('收起会话面板并返回空间画布', 'Close session and return to arena')}" title="${t('收起会话', 'Close session')}">←</button>
            <span class="session-peer-avatar" style="background-color:${palette.bg};" title="${escapeHtml(getDeviceTypeLabel(peer.deviceType))}">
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
            <button type="button" class="btn btn-primary" id="btn-pick-files">${t('发文件', 'Files')}</button>
            <button type="button" class="btn btn-soft" id="btn-pick-folder">${t('发文件夹', 'Folder')}</button>
          </div>
        </header>

        <div class="session-telemetry-bar" id="session-telemetry-bar" hidden>
          <div class="telemetry-stats">
            <span class="telemetry-live tabular" id="waveform-speed">0 B/s</span>
            <span class="telemetry-peak tabular" id="waveform-peak">${t('峰值', 'Peak')} 0 B/s</span>
            <span class="telemetry-channels" id="telemetry-channels" title="${t('4 路并发 WebRTC DataChannel', '4 parallel WebRTC DataChannels')}">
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
            <label for="chat-input" class="visually-hidden">${t('输入要发送的文本消息', 'Type a message to send')}</label>
            <textarea
              id="chat-input"
              class="chat-textarea"
              rows="1"
              placeholder="${t('输入消息，或粘贴图片/文件（Enter 发送）', 'Type a message, or paste images/files (Enter)')}"
            ></textarea>
            <button type="submit" class="btn btn-primary" id="chat-send-btn">${t('发送', 'Send')}</button>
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
            <button type="button" class="att-remove-btn" data-remove-att="${idx}" aria-label="${t('移除', 'Remove')} ${escapeHtml(att.item.name)}">×</button>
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
    speedEl.textContent = active.length > 0 ? `${formatBytes(totalSpeed)}/s` : t('直传校验完成', 'Transfer Verified');
    peakEl.textContent = `${t('峰值', 'Peak')} ${formatBytes(this.waveform.getPeakBps())}/s`;
    channelsEl.dataset.active = active.length > 0 ? 'true' : 'false';
    const modeKey = `${latestMode}:${isEn() ? 'en' : 'zh'}`;
    if (channelsEl.dataset.modeKey !== modeKey) {
      channelsEl.dataset.mode = latestMode;
      channelsEl.dataset.modeKey = modeKey;
      channelsEl.title = isLan
        ? t('局域网高速中转（中转服务器 HTTPS 内存零落盘流式管道）', 'LAN Relay (Zero-disk HTTPS memory stream)')
        : t('4 路并发 WebRTC DataChannel', '4 parallel WebRTC DataChannels');
      channelsEl.innerHTML = isLan
        ? `<span class="telemetry-lan-tag">⚡ ${t('LAN 中转', 'LAN Relay')}</span>`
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

    const typeLabel = getDeviceTypeLabel(this.activePeer.deviceType);
    const state = this.rtcSnapshot?.state ?? 'idle';
    const label =
      state === 'connected'
        ? t('已建立 P2P 直连', 'P2P Direct Ready')
        : state === 'connecting'
          ? t('正在建立局域网直连...', 'Connecting over LAN...')
          : state === 'reconnecting'
            ? t('网络波动，正在尝试直连重连...', 'Network blip, reconnecting...')
            : state === 'failed'
              ? t('直连失败', 'Direct link failed')
              : t('准备连接', 'Ready to connect');

    statusEl.title =
      state === 'connected'
        ? t(`${typeLabel} · DTLS 端到端加密信令通道已就绪`, `${typeLabel} · DTLS encrypted signaling ready`)
        : `${typeLabel} · ${label}`;
    statusEl.innerHTML = `<span class="status-dot" data-state="${state}" aria-hidden="true"></span><span class="peer-status-text">${escapeHtml(label)}</span>`;

    if (diagEl) {
      if (state === 'failed' && this.rtcSnapshot?.diagnostic) {
        diagEl.hidden = false;
        diagEl.innerHTML = `
          <span>${escapeHtml(this.rtcSnapshot.diagnostic)}</span>
          <button type="button" class="btn btn-soft" id="btn-retry-rtc">${t('重试直连', 'Retry')}</button>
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
      .map((item) => {
        const pct =
          item.totalBytes > 0 ? Math.min(100, Math.round((item.bytesTransferred / item.totalBytes) * 100)) : 100;
        const dirText = t(
          item.direction === 'send' ? '发送' : '接收',
          item.direction === 'send' ? 'Send' : 'Receive',
        );
        const dirSep = isEn() ? ': ' : '：';
        const metaLine = this.formatTransferMetaLine(item, pct);
        const showProgressBar =
          item.status === 'waiting_accept' ||
          item.status === 'transferring' ||
          item.status === 'paused' ||
          item.status === 'verifying';

        let buttons = '';
        if (item.status === 'waiting_accept' && item.direction === 'receive') {
          buttons = `
            <button type="button" class="btn btn-primary" data-tact="accept" data-tid="${escapeHtml(item.transferId)}">${t('同意并保存', 'Accept & Save')}</button>
            ${item.transportMode === 'lan-stream' ? `<button type="button" class="btn btn-soft" data-tact="accept-webrtc" data-tid="${escapeHtml(item.transferId)}">${t('改用纯 P2P', 'Use P2P')}</button>` : ''}
            <button type="button" class="btn btn-danger-soft" data-tact="reject" data-tid="${escapeHtml(item.transferId)}">${t('拒绝', 'Decline')}</button>
          `;
        } else if (item.status === 'transferring') {
          const pauseBtn =
            item.canPause !== false
              ? `<button type="button" class="btn btn-soft" data-tact="pause" data-tid="${escapeHtml(item.transferId)}" data-dir="${item.direction}">${t('暂停', 'Pause')}</button>`
              : '';
          buttons = `
            ${pauseBtn}
            <button type="button" class="btn btn-danger-soft" data-tact="cancel" data-tid="${escapeHtml(item.transferId)}" data-dir="${item.direction}">${t('取消', 'Cancel')}</button>
          `;
        } else if (item.status === 'paused') {
          buttons = `
            <button type="button" class="btn btn-primary" data-tact="resume" data-tid="${escapeHtml(item.transferId)}" data-dir="${item.direction}">${t('继续', 'Resume')}</button>
            <button type="button" class="btn btn-danger-soft" data-tact="cancel" data-tid="${escapeHtml(item.transferId)}" data-dir="${item.direction}">${t('取消', 'Cancel')}</button>
          `;
        } else if (item.status === 'waiting_accept' && item.direction === 'send') {
          buttons = `
            <button type="button" class="btn btn-danger-soft" data-tact="cancel" data-tid="${escapeHtml(item.transferId)}" data-dir="${item.direction}">${t('撤回', 'Withdraw')}</button>
          `;
        } else if (item.status === 'completed' && item.direction === 'receive' && item.downloadFile) {
          buttons = isIosStandalonePwa()
            ? `<button type="button" class="btn btn-primary transfer-save-btn" data-tact="save-again" data-tid="${escapeHtml(item.transferId)}" title="${t('保存到文件或相册', 'Save to Files or Photos')}">${t('保存', 'Save')}</button>`
            : `<button type="button" class="btn btn-ghost btn-icon transfer-redownload-btn" data-tact="save-again" data-tid="${escapeHtml(item.transferId)}" title="${t('重新导出保存到本地', 'Save a copy again')}" aria-label="${t('重新导出保存', 'Save copy')}">↓</button>`;
        }

        const courierHtml =
          item.status === 'transferring'
            ? `<span class="progress-courier" aria-hidden="true">${renderWingedParcelSvg(24)}</span>`
            : '';

        const verifiedBadge =
          item.status === 'completed' ? `<span aria-hidden="true">${renderVerifiedCheckSvg(20)}</span>` : '';

        const firstFile = item.files[0];
        const fileKind = classifyFileType(
          firstFile?.name ?? item.title,
          firstFile?.mime ?? '',
          item.isFolder || item.files.length > 1,
        );
        const countBadge =
          item.files.length > 1 ? `<span class="transfer-thumb-count">×${item.files.length}</span>` : '';
        const mediaHtml = item.previewUrl
          ? `<div class="transfer-media">
              <button
                type="button"
                class="transfer-thumb-btn"
                data-preview-url="${escapeHtml(item.previewUrl)}"
                data-preview-title="${escapeHtml(item.title)}"
                title="${t('点击查看大图预览', 'Click to preview full image')}"
              >
                <img class="transfer-thumb" src="${escapeHtml(item.previewUrl)}" alt="${escapeHtml(item.title)}" />
                ${countBadge}
              </button>
            </div>`
          : `<div class="transfer-media">
              <span class="transfer-type-icon" data-kind="${fileKind}" aria-hidden="true">
                ${renderFileTypeIconSvg(firstFile?.name ?? item.title, firstFile?.mime ?? '', item.isFolder || item.files.length > 1, 28)}
              </span>
            </div>`;

        const progressHtml = showProgressBar
          ? `<div class="progress-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
              <div class="progress-fill" style="width:${pct}%">${courierHtml}</div>
            </div>`
          : '';

        return `
          <article class="transfer-row" data-tid="${escapeHtml(item.transferId)}" data-status="${item.status}">
            <div class="transfer-row-top">
              ${mediaHtml}
              <div class="transfer-file-info">
                <div class="transfer-file-title" style="display:flex;align-items:center;gap:0.4rem;">
                  ${verifiedBadge}
                  <span>${dirText}${dirSep}${escapeHtml(item.title)}</span>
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
            void saveReceivedFile(
              item.downloadFile,
              item.downloadFilename || item.files[0]?.name || 'download',
            );
          }
        }
      });
    });

    listEl.querySelectorAll<HTMLButtonElement>('[data-preview-url]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const url = btn.dataset.previewUrl;
        const title = btn.dataset.previewTitle || t('图片预览', 'Image Preview');
        if (url) {
          this.callbacks.onPreviewImage?.(url, title);
        }
      });
    });
  }

  private localizeSinkSummary(summary: string | undefined): string | undefined {
    if (!summary) return undefined;
    if (isEn()) {
      switch (summary) {
        case '已完成下载':
          return 'Saved';
        case '已打包为 ZIP 下载':
          return 'Saved as ZIP';
        case '已写入所选文件夹':
          return 'Saved to folder';
        case '已保存至所选文件':
          return 'Saved to file';
        case '已通过浏览器原生流式下载保存':
          return 'Saved via native stream';
        case '已接收 · 点保存存入文件/相册':
          return 'Received · Tap Save to export';
        case '已接收 · 点保存导出 ZIP':
          return 'Received · Tap Save for ZIP';
        default:
          return summary;
      }
    }
    switch (summary) {
      case 'Saved':
        return '已完成下载';
      case 'Saved as ZIP':
        return '已打包为 ZIP 下载';
      case 'Saved to folder':
        return '已写入所选文件夹';
      case 'Saved to file':
        return '已保存至所选文件';
      case 'Saved via native stream':
        return '已通过浏览器原生流式下载保存';
      case 'Received · Tap Save to export':
        return '已接收 · 点保存存入文件/相册';
      case 'Received · Tap Save for ZIP':
        return '已接收 · 点保存导出 ZIP';
      default:
        return summary;
    }
  }

  private formatTransferModeTag(item: TransferProgressSnapshot): string {
    const base = item.transportMode === 'lan-stream' ? `⚡ ${t('高速中转', 'LAN Relay')}` : `🔗 ${t('纯 P2P', 'Pure P2P')}`;
    return item.status === 'waiting_accept' ? `${t('提议 ', 'Proposed ')}${base}` : base;
  }

  private formatTransferMetaLine(item: TransferProgressSnapshot, pct: number): string {
    const modeTag = this.formatTransferModeTag(item);
    if (item.status === 'transferring') {
      return `${modeTag} · ${formatBytes(item.bytesTransferred)} / ${formatBytes(item.totalBytes)} (${pct}%)`;
    }
    const statusText = this.formatTransferStatusText(item);
    if (item.status === 'completed') {
      const timeSuffix = item.completedAt
        ? ` · ${new Date(item.completedAt).toLocaleTimeString(getTimeLocale(), { hour: '2-digit', minute: '2-digit' })}`
        : '';
      return `${modeTag} · ${formatBytes(item.totalBytes)} · ${statusText}${timeSuffix}`;
    }
    return `${modeTag} · ${formatBytes(item.bytesTransferred)} / ${formatBytes(item.totalBytes)} (${pct}%) · ${statusText}`;
  }

  private formatTransferStatusText(item: TransferProgressSnapshot): string {
    const sinkSummary = this.localizeSinkSummary(item.sinkSummary);
    return item.status === 'waiting_accept'
      ? item.direction === 'send'
        ? t('等待对方同意接收', 'Waiting for peer approval')
        : t('等待你点击同意保存', 'Waiting for your confirmation')
      : item.status === 'transferring'
        ? t('正在传输', 'Transferring')
        : item.status === 'paused'
          ? t('已暂停，可随时恢复', 'Paused')
          : item.status === 'verifying'
            ? t('正在完成 SHA-256 校验', 'Verifying SHA-256 checksum')
            : item.status === 'completed'
              ? item.transportMode === 'lan-stream' && item.canPause === false
                ? (sinkSummary ? `${sinkSummary} · ${t('HTTPS 流式直下完成', 'HTTPS stream complete')}` : t('已完成高速流式传输', 'Stream transfer complete'))
                : (sinkSummary ? `${sinkSummary} · ${t('SHA-256 校验通过', 'SHA-256 verified')}` : t('已完成且 SHA-256 校验通过', 'Complete · SHA-256 verified'))
              : item.status === 'rejected'
                ? t('对方已拒绝接收', 'Declined by peer')
                : item.status === 'cancelled'
                  ? t('已取消', 'Cancelled')
                  : item.errorMessage || t('传输异常', 'Transfer failed');
  }

  private renderMessages(): void {
    const feedEl = this.container.querySelector<HTMLElement>('#chat-feed');
    if (!feedEl) return;

    const completedCount = this.transfers.filter((tr) => tr.status === 'completed').length;
    const lastMsg = this.messages[this.messages.length - 1];
    const chatSig = `${this.messages.length}:${lastMsg?.id ?? ''}:c${completedCount}:t${this.transfers.length > 0 ? 1 : 0}`;
    if (chatSig === this.lastChatRenderSig) {
      return;
    }
    this.lastChatRenderSig = chatSig;

    if (this.messages.length === 0 && this.transfers.length === 0) {
      feedEl.innerHTML = `
        <p class="panel-subtitle" style="text-align:center;padding:2.5rem 0;">
          ${t('拖入文件或发送第一条消息，数据将直接发往对方终端。', 'Drop files or send a message to start transferring directly.')}
        </p>
      `;
      return;
    }

    const summaryParts: string[] = [];
    if (this.messages.length > 0) {
      summaryParts.push(
        isEn()
          ? `${this.messages.length} ${this.messages.length === 1 ? 'message' : 'messages'}`
          : `${this.messages.length} 条消息`,
      );
    }
    if (completedCount > 0) {
      summaryParts.push(
        isEn()
          ? `${completedCount} ${completedCount === 1 ? 'transfer' : 'transfers'}`
          : `${completedCount} 次文件传输`,
      );
    }
    const historyHeaderHtml =
      summaryParts.length > 0
        ? `<div class="chat-history-bar">
            <span>${t('已本地保存 ', 'Saved locally: ')}${summaryParts.join(' · ')}</span>
            <button type="button" class="chat-clear-btn" id="btn-clear-chat">${t('清空记录', 'Clear')}</button>
          </div>`
        : '';

    feedEl.innerHTML =
      historyHeaderHtml +
      this.messages
        .map((m) => {
          const timeStr = new Date(m.sentAt).toLocaleTimeString(getTimeLocale(), {
            hour: '2-digit',
            minute: '2-digit',
          });
          const newClass = m.isNew ? 'is-new' : '';
          m.isNew = false;
          return `
            <div class="chat-bubble-row ${newClass}" data-self="${m.fromSelf}">
              <div class="chat-bubble">${escapeHtml(m.text)}</div>
              <div class="chat-meta-row">
                <button type="button" class="chat-copy-btn" data-copy-id="${escapeHtml(m.id)}">${t('复制', 'Copy')}</button>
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
