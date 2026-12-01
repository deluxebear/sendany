import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/animations.css';

import { RtcManager, type PeerConnectionSnapshot } from './net/rtc';
import {
  SignalingClient,
  detectDeviceType,
  generateDefaultDeviceName,
  type PeerInfo,
  type ServerConfig,
} from './net/signaling';
import { collectFromClipboardData, type CollectedSelection } from './transfer/folder-reader';
import {
  formatBytes,
  type ControlMessage,
  type TransferProgressSnapshot,
  type TransportMode,
} from './transfer/protocol';
import { TransferReceiver } from './transfer/receiver';
import { TransferSender, type PeerTransport } from './transfer/sender';
import { closeTopLayerDialog, wireDialogEnhancements } from './ui/dialog';
import { renderSchemeIconSvg, renderSoundIconSvg } from './ui/icons';
import { LobbyView } from './ui/lobby';
import { renderQrSvg } from './ui/qr';
import { SessionView, type ChatMessageItem } from './ui/session';
import {
  clearChatHistory,
  clearTransferHistory,
  createCompactImageThumbnail,
  getPeerStorageKey,
  loadChatDraft,
  loadChatHistory,
  loadTransferHistory,
  saveChatDraft,
  saveChatHistory,
  upsertTransferHistory,
  type StoredTransferRecord,
} from './ui/chat-storage';
import { ArcadeStatsManager } from './ui/arcade-stats';
import { formatTransferTitle, getLocale, isEn, t, toggleLocale } from './ui/i18n';
import { SoundEngine } from './ui/sound';
import { ThemeManager } from './ui/theme';
import { ToastManager } from './ui/toast';

const STORAGE_NAME_KEY = 'sendany_device_name';
const STORAGE_ROOM_KEY = 'sendany_last_room';
const STORAGE_CLIENT_ID_KEY = 'sendany_client_id';
const STORAGE_TRANSPORT_MODE_KEY = 'sendany_transport_mode';
const STORAGE_AUTO_ACCEPT_KEY = 'sendany_auto_accept';

const toast = new ToastManager();
const themeManager = new ThemeManager();
const sound = new SoundEngine();
const arcadeStats = new ArcadeStatsManager();
const transferPeakSpeeds = new Map<string, number>();
const transferMilestones = new Map<string, number>();
const transferLastStatus = new Map<string, TransferProgressSnapshot['status']>();
const rewardedTransfers = new Set<string>();
const rewardTextByTransfer = new Map<string, string>();

const appShell = document.getElementById('app-shell')!;
const lobbyPanel = document.getElementById('lobby-panel')!;
const sessionPanel = document.getElementById('session-panel')!;
const appGithubLink = document.getElementById('app-github-link') as HTMLAnchorElement | null;
const appVersionLabel = document.getElementById('app-version');
const selfNameLabel = document.getElementById('self-name-label')!;
const selfOnlineDot = document.getElementById('self-online-dot')!;
const btnRenameSelf = document.getElementById('btn-rename-self') as HTMLButtonElement;
const tabLobby = document.getElementById('tab-lobby')!;
const tabRoom = document.getElementById('tab-room')!;
const btnSchemeToggle = document.getElementById('btn-scheme-toggle') as HTMLButtonElement;
const btnSoundToggle = document.getElementById('btn-sound-toggle') as HTMLButtonElement;
const btnLangToggle = document.getElementById('btn-lang-toggle') as HTMLButtonElement;
const btnAutoAccept = document.getElementById('btn-auto-accept') as HTMLButtonElement;
const btnTransportMode = document.getElementById('btn-transport-mode') as HTMLButtonElement;

// Dialog elements
const incomingDialog = document.getElementById('incoming-dialog') as HTMLDialogElement;
const incomingDesc = document.getElementById('incoming-dialog-desc')!;
const incomingModePanel = document.getElementById('incoming-mode-panel')!;
const incomingAutoAcceptCheck = document.getElementById('incoming-auto-accept-check') as HTMLInputElement;
const incomingAcceptBtn = document.getElementById('incoming-accept-btn') as HTMLButtonElement;
const incomingRejectBtn = document.getElementById('incoming-reject-btn') as HTMLButtonElement;

const imagePreviewDialog = document.getElementById('image-preview-dialog') as HTMLDialogElement;
const imagePreviewTitle = document.getElementById('image-preview-title')!;
const imagePreviewImg = document.getElementById('image-preview-img') as HTMLImageElement;

const roomDialog = document.getElementById('room-dialog') as HTMLDialogElement;
const roomQrBox = document.getElementById('room-qr-box')!;
const roomQrUrl = document.getElementById('room-qr-url')!;
const roomCodeInput = document.getElementById('room-code-input') as HTMLInputElement;

const renameDialog = document.getElementById('rename-dialog') as HTMLDialogElement;
const renameInput = document.getElementById('rename-input') as HTMLInputElement;

const authDialog = document.getElementById('auth-dialog') as HTMLDialogElement;
const authPasswordInput = document.getElementById('auth-password-input') as HTMLInputElement;
const authErrorMsg = document.getElementById('auth-error-msg')!;

const helpDialog = document.getElementById('help-dialog') as HTMLDialogElement;
const helpCaSection = document.getElementById('help-ca-section')!;

// State
const deviceType = detectDeviceType();
let clientId = localStorage.getItem(STORAGE_CLIENT_ID_KEY)?.trim() || '';
if (!clientId) {
  clientId = crypto.randomUUID();
  localStorage.setItem(STORAGE_CLIENT_ID_KEY, clientId);
}
let myName = localStorage.getItem(STORAGE_NAME_KEY)?.trim() || generateDefaultDeviceName(deviceType);
localStorage.setItem(STORAGE_NAME_KEY, myName);
selfNameLabel.textContent = myName;

const urlRoom = new URLSearchParams(window.location.search).get('room');
let currentRoom = urlRoom ? urlRoom.trim().toUpperCase() : localStorage.getItem(STORAGE_ROOM_KEY) || 'lobby';
if (!currentRoom) currentRoom = 'lobby';

let serverConfig: ServerConfig = {
  requiresAuth: false,
  authenticated: true,
  iceServers: [],
  httpsUrl: window.location.origin,
  httpUrl: null,
  tlsEnabled: window.location.protocol === 'https:',
  hasLocalCa: false,
};

let selfId = '';
let selfStatus = 'connecting';
let peers: PeerInfo[] = [];
let selectedPeerId: string | null = null;
const savedTransportMode = localStorage.getItem(STORAGE_TRANSPORT_MODE_KEY);
let transportMode: TransportMode = savedTransportMode === 'webrtc' ? 'webrtc' : 'lan-stream';
let autoAccept = localStorage.getItem(STORAGE_AUTO_ACCEPT_KEY) === 'true';
const rtcSnapshots = new Map<string, PeerConnectionSnapshot>();
const chatByPeerKey = new Map<string, ChatMessageItem[]>();
const transferHistoryByPeerKey = new Map<string, StoredTransferRecord[]>();
const dismissedTransferIds = new Set<string>();
const pendingOfferQueue: TransferProgressSnapshot[] = [];
let activeIncomingTransferId: string | null = null;
let activeIncomingMode: TransportMode = 'lan-stream';

function getPeerKeyForId(peerId: string): string {
  const peer = peers.find((p) => p.id === peerId);
  return peer ? getPeerStorageKey(peer) : `id:${peerId}`;
}

function getChatMessagesForPeer(peer: PeerInfo): ChatMessageItem[] {
  const key = getPeerStorageKey(peer);
  let list = chatByPeerKey.get(key);
  if (!list) {
    list = loadChatHistory(key, peer.id);
    chatByPeerKey.set(key, list);
  } else {
    for (const m of list) {
      m.peerId = peer.id;
    }
  }
  return list;
}

function getTransferHistoryForPeer(peer: PeerInfo): StoredTransferRecord[] {
  const key = getPeerStorageKey(peer);
  let list = transferHistoryByPeerKey.get(key);
  if (!list) {
    list = loadTransferHistory(key);
    transferHistoryByPeerKey.set(key, list);
  }
  return list;
}

function storedRecordToSnapshot(rec: StoredTransferRecord, peerId: string): TransferProgressSnapshot {
  const count = Math.max(1, rec.fileCount || 1);
  const files = Array.from({ length: count }, (_, index) => ({
    index,
    name: rec.firstFileName,
    relativePath: rec.firstFileName,
    size: index === 0 ? rec.totalBytes : 0,
    mime: rec.firstFileMime,
    fingerprint: '',
  }));
  const title = rec.isFolder
    ? isEn()
      ? rec.title.replace(/（(\d+)\s*个文件）$/, (_, n) => ` (${n} ${Number(n) === 1 ? 'file' : 'files'})`)
      : rec.title
    : formatTransferTitle(false, undefined, files);
  return {
    transferId: rec.transferId,
    direction: rec.direction,
    peerId,
    transportMode: rec.transportMode,
    isFolder: rec.isFolder,
    title,
    files,
    currentFileIndex: count,
    bytesTransferred: rec.totalBytes,
    totalBytes: rec.totalBytes,
    speedBps: 0,
    etaSeconds: 0,
    status: 'completed',
    verifiedCount: count,
    sinkSummary: rec.sinkSummary,
    previewUrl: rec.thumbDataUrl,
    completedAt: rec.completedAt,
    isHistory: true,
  };
}

// Core engines
const signaling = new SignalingClient(myName, deviceType, currentRoom, clientId);
const sender = new TransferSender();
const receiver = new TransferReceiver();
const rtc = new RtcManager(signaling, {
  onControlMessage: (transport, msg) => handlePeerControl(transport, msg),
  onBinaryChunk: (_peerId, buf) => receiver.handleBinaryChunk(buf),
  onPeerConnected: (transport) => {
    sender.onPeerReconnected(transport.peerId);
    flushQueuedSends(transport.peerId);
    refreshViews();
  },
  onPeerDisconnected: (peerId) => {
    sender.onPeerDisconnected(peerId);
    receiver.onPeerDisconnected(peerId);
    refreshViews();
  },
  onStateChange: (snap) => {
    rtcSnapshots.set(snap.peerId, snap);
    lobbyView.setRtcSnapshot(snap);
    if (snap.peerId === selectedPeerId) {
      refreshSessionView();
    }
  },
});

const queuedSelections = new Map<string, CollectedSelection[]>();
let armedClipboardSelection: CollectedSelection | null = null;

function clearArmedClipboard(): void {
  armedClipboardSelection = null;
  lobbyView.setArmedClipboard(null);
}

function flushQueuedSends(peerId: string): void {
  const transport = rtc.getTransport(peerId);
  if (!transport || rtc.getState(peerId).state !== 'connected') return;
  if (sender.hasActiveJobsForPeer(peerId)) return;
  const q = queuedSelections.get(peerId);
  if (!q || q.length === 0) return;
  const sel = q.shift()!;
  if (q.length === 0) {
    queuedSelections.delete(peerId);
  }
  sender.startBatch(transport, sel.files, sel.isFolder, sel.rootName, transportMode);
}

const lobbyView = new LobbyView(lobbyPanel, {
  onSelectPeer: (peerId) => {
    if (armedClipboardSelection) {
      const pending = armedClipboardSelection;
      clearArmedClipboard();
      sound.playTransferStart();
      lobbyView.emitBeamToPeer(peerId, lobbyView.getPeerCardElement(peerId));
      sendSelectionToPeer(peerId, pending);
      return;
    }
    sound.playSelect();
    selectedPeerId = peerId;
    appShell.dataset.sessionOpen = 'true';
    appShell.dataset.mobileView = 'session';
    rtc.ensureConnected(peerId);
    lobbyView.setSelectedPeer(peerId);
    refreshSessionView();
  },
  onDropFilesOnPeer: (peerId, selection, targetEl) => {
    clearArmedClipboard();
    sound.playTransferStart();
    lobbyView.emitBeamToPeer(peerId, targetEl);
    sendSelectionToPeer(peerId, selection);
  },
  onOpenRoomQr: () => openRoomQrModal(),
  onLeaveRoom: () => switchRoom('lobby'),
  onClickSelf: () => openRenameModal(),
  onClickRelayHub: () => helpDialog.showModal(),
  onHoverPeer: () => sound.playHoverLock(),
  onCancelArmedClipboard: () => clearArmedClipboard(),
});

const sessionView = new SessionView(sessionPanel, {
  onBackMobile: () => {
    selectedPeerId = null;
    appShell.dataset.sessionOpen = 'false';
    appShell.dataset.mobileView = 'lobby';
    lobbyView.setSelectedPeer(null);
    refreshSessionView();
  },
  onRetryConnect: (peerId) => {
    rtc.retryPeer(peerId);
  },
  onSendSelection: (peerId, selection, anchorEl) => {
    sound.playTransferStart();
    lobbyView.emitBeamToPeer(peerId, anchorEl);
    sendSelectionToPeer(peerId, selection);
  },
  onSendText: (peerId, text) => {
    sound.playChatSend();
    lobbyView.emitBeamToPeer(peerId);
    sendTextToPeer(peerId, text);
  },
  onAcceptTransfer: (transferId, mode) => {
    const chosenMode = mode ?? (transportMode === 'webrtc' ? 'webrtc' : undefined);
    if (incomingDialog.open && activeIncomingTransferId === transferId) {
      void closeTopLayerDialog(incomingDialog);
    }
    void receiver.acceptOffer(transferId, chosenMode);
  },
  onRejectTransfer: (transferId) => {
    if (incomingDialog.open && activeIncomingTransferId === transferId) {
      void closeTopLayerDialog(incomingDialog);
    }
    receiver.rejectOffer(transferId);
  },
  onPauseTransfer: (transferId, dir) => {
    if (dir === 'send') sender.pause(transferId);
    else receiver.pause(transferId);
  },
  onResumeTransfer: (transferId, dir) => {
    if (dir === 'send') sender.resume(transferId);
    else receiver.resume(transferId);
  },
  onCancelTransfer: (transferId, dir) => {
    if (dir === 'send') sender.cancel(transferId);
    else receiver.cancel(transferId);
  },
  onCopySuccess: () => {
    void toast.show(t('文本已复制到剪贴板', 'Copied to clipboard'), 'success', 2200);
  },
  onTransferCompleted: (peerId, transferId) => {
    lobbyView.emitArrival(peerId, rewardTextByTransfer.get(transferId));
  },
  getPeerTargetElement: (peerId) => lobbyView.getPeerCardElement(peerId),
  onClearChat: (peerId) => {
    const peer = peers.find((p) => p.id === peerId);
    const key = peer ? getPeerStorageKey(peer) : getPeerKeyForId(peerId);
    chatByPeerKey.set(key, []);
    transferHistoryByPeerKey.set(key, []);
    clearChatHistory(key);
    clearTransferHistory(key);
    for (const tr of [...sender.getJobsForPeer(peerId), ...receiver.getJobsForPeer(peerId)]) {
      if (tr.status === 'completed' || tr.status === 'cancelled' || tr.status === 'rejected' || tr.status === 'error') {
        dismissedTransferIds.add(tr.transferId);
      }
    }
    receiver.cleanupCompletedCaches();
    refreshSessionView();
    void toast.show(t('已清空与该设备的本地聊天与传输记录', 'Cleared local chat and transfer history'), 'info', 2200);
  },
  onPreviewImage: (url, title) => {
    imagePreviewTitle.textContent = title;
    imagePreviewImg.src = url;
    imagePreviewImg.alt = title;
    imagePreviewDialog.showModal();
  },
  getDraft: (peerId) => loadChatDraft(getPeerKeyForId(peerId)),
  onDraftChange: (peerId, text) => {
    saveChatDraft(getPeerKeyForId(peerId), text);
  },
});

function sendSelectionToPeer(peerId: string, selection: CollectedSelection): void {
  if (selection.files.length === 0) return;
  selectedPeerId = peerId;
  appShell.dataset.sessionOpen = 'true';
  appShell.dataset.mobileView = 'session';
  lobbyView.setSelectedPeer(peerId);

  const itemsToEnqueue: CollectedSelection[] =
    !selection.isFolder && selection.files.length > 1
      ? selection.files.map((item) => ({ files: [item], isFolder: false }))
      : [selection];

  const list = queuedSelections.get(peerId) ?? [];
  list.push(...itemsToEnqueue);
  queuedSelections.set(peerId, list);

  rtc.ensureConnected(peerId);
  const state = rtc.getState(peerId).state;
  const hadActiveJob = sender.hasActiveJobsForPeer(peerId);
  flushQueuedSends(peerId);

  if (state !== 'connected') {
    void toast.show(
      t('正在建立连接，连通后将自动发起文件请求', 'Connecting... transfer will start once connected'),
      'info',
      3000,
    );
  } else if (!selection.isFolder && selection.files.length > 1) {
    void toast.show(
      hadActiveJob
        ? t(`已加入发送队列：共 ${selection.files.length} 个文件，将逐个发送`, `Queued ${selection.files.length} files for sequential transfer`)
        : t(`正在逐个发送 ${selection.files.length} 个文件`, `Sending ${selection.files.length} files one by one`),
      'info',
      2600,
    );
  }
  refreshSessionView();
}

function sendTextToPeer(peerId: string, text: string): void {
  const transport = rtc.ensureConnected(peerId);
  const id = crypto.randomUUID();
  const sentAt = Date.now();
  try {
    transport.sendControl({ type: 'text', id, text, sentAt });
    const peer = peers.find((p) => p.id === peerId);
    const key = peer ? getPeerStorageKey(peer) : getPeerKeyForId(peerId);
    const list = peer ? getChatMessagesForPeer(peer) : (chatByPeerKey.get(key) ?? []);
    list.push({ id, peerId, fromSelf: true, text, sentAt, isNew: true });
    chatByPeerKey.set(key, list);
    saveChatHistory(key, list);
    refreshSessionView();
  } catch {
    void toast.show(t('P2P 直连尚未就绪，请稍候再试', 'P2P connection is not ready yet'), 'warn', 2800);
  }
}

function handlePeerControl(transport: PeerTransport, msg: ControlMessage): void {
  if (msg.type === 'text') {
    sound.playChatReceive();
    const peer = peers.find((p) => p.id === transport.peerId);
    const key = peer ? getPeerStorageKey(peer) : getPeerKeyForId(transport.peerId);
    const list = peer ? getChatMessagesForPeer(peer) : (chatByPeerKey.get(key) ?? []);
    list.push({
      id: msg.id,
      peerId: transport.peerId,
      fromSelf: false,
      text: msg.text,
      sentAt: msg.sentAt,
      isNew: true,
    });
    chatByPeerKey.set(key, list);
    saveChatHistory(key, list);
    if (selectedPeerId !== transport.peerId) {
      const peerName = peers.find((p) => p.id === transport.peerId)?.name || t('对方', 'Peer');
      void toast.show(t(`收到来自 ${peerName} 的消息`, `New message from ${peerName}`), 'info', 3600);
      if (!selectedPeerId) {
        selectedPeerId = transport.peerId;
        appShell.dataset.sessionOpen = 'true';
        lobbyView.setSelectedPeer(selectedPeerId);
      }
    }
    refreshSessionView();
    return;
  }

  if (
    msg.type === 'offer' ||
    msg.type === 'file_done' ||
    msg.type === 'resume_query'
  ) {
    receiver.handleControl(transport, msg);
    return;
  }

  if (
    msg.type === 'accept' ||
    msg.type === 'reject' ||
    msg.type === 'ack' ||
    msg.type === 'file_verified' ||
    msg.type === 'resume_state'
  ) {
    sender.handleControl(msg);
    return;
  }

  // Shared control messages (pause / resume / cancel) routed to whichever manager owns transferId.
  if (msg.type === 'pause' || msg.type === 'resume' || msg.type === 'cancel') {
    if (receiver.getJob(msg.transferId)) {
      receiver.handleControl(transport, msg);
    } else {
      sender.handleControl(msg);
    }
  }
}

function showNextIncomingModal(): void {
  while (!incomingDialog.open && pendingOfferQueue.length > 0 && autoAccept) {
    const offer = pendingOfferQueue.shift()!;
    const proposedMode: TransportMode = offer.transportMode === 'lan-stream' ? 'lan-stream' : 'webrtc';
    const chosenMode: TransportMode = proposedMode === 'webrtc' ? 'webrtc' : transportMode;
    void receiver.acceptOffer(offer.transferId, chosenMode, { autoAccepted: true });
  }
  if (incomingDialog.open || pendingOfferQueue.length === 0) return;
  const offer = pendingOfferQueue.shift()!;
  activeIncomingTransferId = offer.transferId;
  incomingAutoAcceptCheck.checked = false;
  const senderName = peers.find((p) => p.id === offer.peerId)?.name || t('局域网设备', 'LAN Peer');
  const proposedMode: TransportMode = offer.transportMode === 'lan-stream' ? 'lan-stream' : 'webrtc';
  incomingDesc.textContent = t(
    `${senderName} 想向你发送「${offer.title}」（共 ${formatBytes(offer.totalBytes)}）。`,
    `${senderName} wants to send "${offer.title}" (${formatBytes(offer.totalBytes)}).`,
  );

  if (proposedMode === 'webrtc') {
    activeIncomingMode = 'webrtc';
    incomingModePanel.innerHTML = `
      <div class="incoming-mode-locked">
        <span class="incoming-mode-title">🔗 ${t('纯 P2P 端到端直连（已锁定）', 'Pure WebRTC P2P (Locked)')}</span>
        <span class="incoming-mode-sub">${t('发送方选择了纯 WebRTC P2P 直连，文件数据不经过中转服务器。', 'Sender chose Pure P2P. File data bypasses the relay server.')}</span>
      </div>
    `;
  } else {
    activeIncomingMode = transportMode === 'webrtc' ? 'webrtc' : 'lan-stream';
    const hintText =
      transportMode === 'webrtc'
        ? t(
            '对方提议「⚡ 高速中转」，已按你当前偏好预选「🔗 纯 P2P」，也可切回高速中转：',
            'Sender proposed "⚡ LAN Relay". Pre-selected "🔗 Pure P2P" per your preference:',
          )
        : t(
            '对方提议「⚡ 高速中转」，你可在同意前确认或改为「🔗 纯 P2P」接收：',
            'Sender proposed "⚡ LAN Relay". Confirm below or switch to "🔗 Pure P2P":',
          );
    incomingModePanel.innerHTML = `
      <p class="incoming-mode-hint">${hintText}</p>
      <div class="incoming-mode-options" role="radiogroup" aria-label="${t('选择本次接收通道', 'Choose transfer channel')}">
        <label class="incoming-mode-option">
          <input type="radio" name="incoming-transport-mode" value="lan-stream" ${activeIncomingMode === 'lan-stream' ? 'checked' : ''} />
          <span class="incoming-mode-copy">
            <span class="incoming-mode-title">⚡ ${t('高速中转（推荐）', 'LAN Relay (Recommended)')}</span>
            <span class="incoming-mode-sub">${t('经中转服务器 HTTPS 内存零落盘流式转发，吃满 Wi-Fi 带宽', 'Zero-disk HTTPS memory stream via local server for full Wi-Fi speed')}</span>
          </span>
        </label>
        <label class="incoming-mode-option">
          <input type="radio" name="incoming-transport-mode" value="webrtc" ${activeIncomingMode === 'webrtc' ? 'checked' : ''} />
          <span class="incoming-mode-copy">
            <span class="incoming-mode-title">🔗 ${t('纯 P2P', 'Pure P2P')}</span>
            <span class="incoming-mode-sub">${t('改用 WebRTC 端到端直连接收，文件不经过中转服务器', 'Receive via direct WebRTC P2P without the relay server')}</span>
          </span>
        </label>
      </div>
    `;
    incomingModePanel
      .querySelectorAll<HTMLInputElement>('input[name="incoming-transport-mode"]')
      .forEach((input) => {
        input.addEventListener('change', () => {
          if (input.checked) {
            activeIncomingMode = input.value === 'webrtc' ? 'webrtc' : 'lan-stream';
          }
        });
      });
  }

  selectedPeerId = offer.peerId;
  appShell.dataset.sessionOpen = 'true';
  appShell.dataset.mobileView = 'session';
  lobbyView.setSelectedPeer(offer.peerId);
  refreshSessionView();
  incomingDialog.showModal();
}

function syncAllTransfersToLobby(): void {
  const allTransfers = peers.flatMap((p) => [
    ...sender.getJobsForPeer(p.id),
    ...receiver.getJobsForPeer(p.id),
  ]);
  lobbyView.setTransfers(allTransfers);
}

function refreshSessionView(): void {
  syncAllTransfersToLobby();
  const peer = peers.find((p) => p.id === selectedPeerId) ?? null;
  if (!peer) {
    appShell.dataset.sessionOpen = 'false';
    sessionView.setSessionData(null, null, [], []);
    return;
  }
  appShell.dataset.sessionOpen = 'true';
  const rtcSnap = rtcSnapshots.get(peer.id) ?? rtc.getState(peer.id);
  const liveTransfers = [
    ...sender.getJobsForPeer(peer.id),
    ...receiver.getJobsForPeer(peer.id),
  ].filter((t) => !dismissedTransferIds.has(t.transferId));
  const liveIds = new Set(liveTransfers.map((t) => t.transferId));
  const historyTransfers = getTransferHistoryForPeer(peer)
    .filter((rec) => !liveIds.has(rec.transferId) && !dismissedTransferIds.has(rec.transferId))
    .map((rec) => storedRecordToSnapshot(rec, peer.id));
  const combinedTransfers = [...historyTransfers, ...liveTransfers];
  const msgs = getChatMessagesForPeer(peer);
  sessionView.setSessionData(peer, rtcSnap, combinedTransfers, msgs);
}

function refreshViews(): void {
  lobbyView.setSelfInfo(myName, deviceType, selfStatus);
  lobbyView.setRoom(currentRoom);
  lobbyView.setPeers(peers);
  refreshSessionView();
}

function updateSelfStatusDot(status: string): void {
  selfStatus = status;
  selfOnlineDot.dataset.status = status;
  const label =
    status === 'connected'
      ? t('已联机 · 点击修改设备名称', 'Online · Click to rename')
      : status === 'connecting' || status === 'reconnecting'
        ? t('正在连接信令服务 · 点击修改设备名称', 'Connecting signaling · Click to rename')
        : t('未联机 · 点击修改设备名称', 'Offline · Click to rename');
  btnRenameSelf.title = label;
  lobbyView.setSelfInfo(myName, deviceType, status);
}

function openRenameModal(): void {
  renameInput.value = myName;
  renameDialog.showModal();
  renameInput.select();
}

function hasActiveTransfers(): boolean {
  if (sender.hasActiveJobs() || receiver.hasActiveJobs()) return true;
  for (const list of queuedSelections.values()) {
    if (list.length > 0) return true;
  }
  return false;
}

function switchRoom(room: string): void {
  const normalized = room === 'lobby' ? 'lobby' : room.trim().toUpperCase();
  if (!normalized || normalized === currentRoom) return;
  if (hasActiveTransfers()) {
    sound.playTransferAbort();
    void toast.show(
      t('⚠️ 当前有文件正在传输中，请等待完成或取消后再切换房间', '⚠️ Transfer in progress. Finish or cancel before switching rooms.'),
      'warn',
      3200,
    );
    return;
  }
  currentRoom = normalized;
  localStorage.setItem(STORAGE_ROOM_KEY, currentRoom);
  clearArmedClipboard();
  rtc.closeAll();
  selectedPeerId = null;
  appShell.dataset.sessionOpen = 'false';
  appShell.dataset.mobileView = 'lobby';
  syncRoomTabs();
  signaling.joinRoom(currentRoom);
}

function syncRoomTabs(): void {
  const isLobby = currentRoom === 'lobby';
  tabLobby.setAttribute('aria-selected', isLobby ? 'true' : 'false');
  tabRoom.setAttribute('aria-selected', !isLobby ? 'true' : 'false');
  const url = new URL(window.location.href);
  if (isLobby) url.searchParams.delete('room');
  else url.searchParams.set('room', currentRoom);
  window.history.replaceState({}, '', url);
}

function generateRoomCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function openRoomQrModal(): void {
  const targetBase = serverConfig.httpsUrl || window.location.origin;
  const shareUrl =
    currentRoom === 'lobby'
      ? targetBase
      : `${targetBase}?room=${encodeURIComponent(currentRoom)}`;
  roomQrBox.innerHTML = renderQrSvg(shareUrl);
  roomQrUrl.textContent = shareUrl;
  roomCodeInput.value = currentRoom === 'lobby' ? '' : currentRoom;
  roomDialog.showModal();
}

function handleTransferProgressUpdate(snap: TransferProgressSnapshot): void {
  if (snap.speedBps > 0) {
    const prev = transferPeakSpeeds.get(snap.transferId) ?? 0;
    if (snap.speedBps > prev) {
      transferPeakSpeeds.set(snap.transferId, snap.speedBps);
    }
  }

  const prevStatus = transferLastStatus.get(snap.transferId);
  if (prevStatus !== snap.status) {
    transferLastStatus.set(snap.transferId, snap.status);
    if (snap.status === 'transferring') {
      if (prevStatus === 'paused') {
        sound.playTransferResume();
      } else if (prevStatus === 'waiting_accept') {
        sound.playTransferStart();
      }
    } else if (snap.status === 'paused' && (prevStatus === 'transferring' || prevStatus === 'waiting_accept')) {
      sound.playTransferPause();
    } else if (snap.status === 'cancelled' || snap.status === 'rejected' || snap.status === 'error') {
      sound.playTransferAbort();
      transferMilestones.delete(snap.transferId);
    }
  }

  if (snap.status === 'transferring' && snap.totalBytes > 0) {
    const quarter = Math.min(3, Math.floor((snap.bytesTransferred / snap.totalBytes) * 4));
    const prevQuarter = transferMilestones.get(snap.transferId) ?? 0;
    if (quarter > prevQuarter && (quarter === 1 || quarter === 2 || quarter === 3)) {
      transferMilestones.set(snap.transferId, quarter);
      sound.playTransferMilestone(quarter);
    }
  }

  if (snap.status === 'completed' && !rewardedTransfers.has(snap.transferId)) {
    rewardedTransfers.add(snap.transferId);
    transferMilestones.delete(snap.transferId);
    const peak = Math.max(snap.speedBps, transferPeakSpeeds.get(snap.transferId) ?? 0);
    const reward = arcadeStats.recordMissionComplete(snap.totalBytes, peak);
    const snapStats = arcadeStats.getSnapshot();
    const rewardLabel = `★ +${reward.earnedXp} XP · ${reward.grade}`;
    rewardTextByTransfer.set(snap.transferId, rewardLabel);
    lobbyView.setArcadeStats(snapStats);

    sound.playComplete(reward.grade);

    const peer = peers.find((p) => p.id === snap.peerId);
    const peerKey = peer ? getPeerStorageKey(peer) : getPeerKeyForId(snap.peerId);
    const firstFile = snap.files[0];
    const rec: StoredTransferRecord = {
      transferId: snap.transferId,
      direction: snap.direction,
      title: snap.title,
      totalBytes: snap.totalBytes,
      isFolder: snap.isFolder,
      fileCount: snap.files.length,
      firstFileName: firstFile?.name ?? snap.title,
      firstFileMime: firstFile?.mime ?? '',
      transportMode: snap.transportMode ?? 'webrtc',
      completedAt: snap.completedAt ?? Date.now(),
      sinkSummary: snap.sinkSummary,
    };
    const existingList = peer ? getTransferHistoryForPeer(peer) : (transferHistoryByPeerKey.get(peerKey) ?? []);
    const nextList = existingList.filter((x) => x.transferId !== rec.transferId);
    nextList.push(rec);
    transferHistoryByPeerKey.set(peerKey, nextList);
    upsertTransferHistory(peerKey, rec);

    if (snap.previewUrl) {
      const previewUrl = snap.previewUrl;
      void fetch(previewUrl)
        .then((res) => res.blob())
        .then((blob) => createCompactImageThumbnail(blob))
        .then((thumbDataUrl) => {
          if (!thumbDataUrl || dismissedTransferIds.has(rec.transferId)) return;
          rec.thumbDataUrl = thumbDataUrl;
          upsertTransferHistory(peerKey, rec);
        })
        .catch(() => undefined);
    }

    if (selectedPeerId !== snap.peerId) {
      lobbyView.emitArrival(snap.peerId, rewardLabel);
    }
    if (reward.leveledUp) {
      sound.playLevelUp(0.28);
      void toast.show(t(`🎉 升级！Lv.${reward.newLevel} ${snapStats.rankTitle}`, `🎉 Level Up! Lv.${reward.newLevel} ${snapStats.rankTitle}`), 'success', 3600);
    }
  }
  if (
    snap.direction === 'send' &&
    (snap.status === 'completed' ||
      snap.status === 'rejected' ||
      snap.status === 'cancelled' ||
      snap.status === 'error')
  ) {
    flushQueuedSends(snap.peerId);
  }
  refreshSessionView();
}

// Wire transfer listeners
sender.onUpdate((snap) => handleTransferProgressUpdate(snap));
sender.onModeNegotiated((info) => {
  if (info.from !== info.to) {
    const targetLabel = info.to === 'webrtc' ? t('🔗 纯 P2P', '🔗 Pure P2P') : t('⚡ 高速中转', '⚡ LAN Relay');
    void toast.show(t(`对方已改用「${targetLabel}」接收「${info.title}」`, `Peer switched to "${targetLabel}" for "${info.title}"`), 'info', 3400);
  }
});
receiver.onUpdate((snap) => handleTransferProgressUpdate(snap));
receiver.onIncomingOffer((snap) => {
  sound.playIncomingOffer();
  if (autoAccept) {
    const senderName = peers.find((p) => p.id === snap.peerId)?.name || t('局域网设备', 'LAN Peer');
    const proposedMode: TransportMode = snap.transportMode === 'lan-stream' ? 'lan-stream' : 'webrtc';
    const chosenMode: TransportMode =
      proposedMode === 'webrtc' ? 'webrtc' : transportMode;
    selectedPeerId = snap.peerId;
    appShell.dataset.sessionOpen = 'true';
    appShell.dataset.mobileView = 'session';
    lobbyView.setSelectedPeer(snap.peerId);
    refreshSessionView();
    void receiver.acceptOffer(snap.transferId, chosenMode, { autoAccepted: true });
    void toast.show(t(`⚡ 已自动接收来自 ${senderName} 的「${snap.title}」`, `⚡ Auto-accepted "${snap.title}" from ${senderName}`), 'info', 2800);
    return;
  }
  pendingOfferQueue.push(snap);
  showNextIncomingModal();
});

// Wire signaling events
signaling.onEvent((ev) => {
  switch (ev.type) {
    case 'welcome':
      selfId = ev.self.id;
      myName = ev.self.name;
      localStorage.setItem(STORAGE_NAME_KEY, myName);
      selfNameLabel.textContent = myName;
      updateSelfStatusDot('connected');
      currentRoom = ev.room;
      peers = ev.peers.filter((p) => p.id !== selfId);
      rtc.setIdentity(selfId, serverConfig.iceServers);
      syncRoomTabs();
      refreshViews();
      break;
    case 'peer_joined':
      if (ev.peer.id !== selfId && !peers.some((p) => p.id === ev.peer.id)) {
        peers = [...peers, ev.peer];
        sound.playPeerJoin();
        refreshViews();
      }
      break;
    case 'peer_left':
      peers = peers.filter((p) => p.id !== ev.peerId);
      queuedSelections.delete(ev.peerId);
      rtc.closePeer(ev.peerId);
      if (selectedPeerId === ev.peerId) {
        selectedPeerId = null;
        appShell.dataset.sessionOpen = 'false';
        appShell.dataset.mobileView = 'lobby';
      }
      refreshViews();
      break;
    case 'peer_updated':
      if (ev.peer.id === selfId) {
        myName = ev.peer.name;
        localStorage.setItem(STORAGE_NAME_KEY, myName);
        selfNameLabel.textContent = myName;
      } else {
        peers = peers.map((p) => (p.id === ev.peer.id ? ev.peer : p));
      }
      refreshViews();
      break;
    case 'signal':
      void rtc.handleSignal(ev.from, ev.payload);
      break;
    case 'status':
      updateSelfStatusDot(ev.status);
      if (ev.status === 'unauthorized') {
        authDialog.showModal();
      } else if (ev.status === 'replaced') {
        void toast.show(
          t('本设备已在另一个标签页或窗口打开，当前页面已断开避免重复显示', 'Device opened in another tab; disconnected here to avoid duplicates'),
          'warn',
          0,
        );
      } else if (ev.status === 'reconnecting') {
        void toast.show(t('信令连接断开，正在自动重连...', 'Signaling disconnected, reconnecting...'), 'warn', 2600);
      }
      break;
    case 'error':
      void toast.show(ev.message, 'error', 4000);
      break;
  }
});

// Wire dialogs
wireDialogEnhancements(incomingDialog, () => {
  activeIncomingTransferId = null;
  setTimeout(showNextIncomingModal, 80);
});
wireDialogEnhancements(roomDialog);
wireDialogEnhancements(renameDialog);
wireDialogEnhancements(authDialog);
wireDialogEnhancements(helpDialog);
wireDialogEnhancements(imagePreviewDialog, () => {
  imagePreviewImg.src = '';
});

document.getElementById('image-preview-close')?.addEventListener('click', () => {
  void closeTopLayerDialog(imagePreviewDialog);
});

incomingAcceptBtn.addEventListener('click', () => {
  const tid = activeIncomingTransferId;
  const chosenMode = activeIncomingMode;
  if (incomingAutoAcceptCheck.checked && !autoAccept) {
    setAutoAccept(true, true);
  }
  if (tid) void receiver.acceptOffer(tid, chosenMode);
  void closeTopLayerDialog(incomingDialog);
});

incomingRejectBtn.addEventListener('click', () => {
  const tid = activeIncomingTransferId;
  void closeTopLayerDialog(incomingDialog).then(() => {
    if (tid) receiver.rejectOffer(tid);
  });
});

document.getElementById('btn-qr-share')?.addEventListener('click', () => openRoomQrModal());
document.getElementById('room-dialog-close')?.addEventListener('click', () => void closeTopLayerDialog(roomDialog));
document.getElementById('room-create-btn')?.addEventListener('click', () => {
  const code = generateRoomCode();
  switchRoom(code);
  void closeTopLayerDialog(roomDialog);
  void toast.show(t(`已创建私密房间 ${code}`, `Private room ${code} created`), 'success', 3000);
});
document.getElementById('room-back-lobby-btn')?.addEventListener('click', () => {
  switchRoom('lobby');
  void closeTopLayerDialog(roomDialog);
});
document.getElementById('room-join-form')?.addEventListener('submit', (e) => {
  e.preventDefault();
  const code = roomCodeInput.value.trim().toUpperCase();
  if (code.length >= 4) {
    switchRoom(code);
    void closeTopLayerDialog(roomDialog);
  }
});

tabLobby.addEventListener('click', () => switchRoom('lobby'));
tabRoom.addEventListener('click', () => {
  if (currentRoom === 'lobby') {
    openRoomQrModal();
  }
});

document.getElementById('btn-rename-self')?.addEventListener('click', () => {
  openRenameModal();
});
document.getElementById('rename-random-btn')?.addEventListener('click', () => {
  renameInput.value = generateDefaultDeviceName(deviceType);
  renameInput.focus();
  renameInput.select();
});
document.getElementById('rename-cancel-btn')?.addEventListener('click', () => void closeTopLayerDialog(renameDialog));
document.getElementById('rename-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const next = renameInput.value.trim();
  if (next) {
    myName = next;
    localStorage.setItem(STORAGE_NAME_KEY, myName);
    selfNameLabel.textContent = myName;
    signaling.rename(myName);
    refreshViews();
    await closeTopLayerDialog(renameDialog);
    void toast.show(t('本机名称已更新', 'Device name updated'), 'success', 2200);
  }
});

document.getElementById('btn-help')?.addEventListener('click', () => helpDialog.showModal());
document.getElementById('help-dialog-close')?.addEventListener('click', () => void closeTopLayerDialog(helpDialog));
document.getElementById('help-ok-btn')?.addEventListener('click', () => void closeTopLayerDialog(helpDialog));

document.getElementById('auth-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  authErrorMsg.hidden = true;
  const resp = await fetch('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: authPasswordInput.value }),
  });
  if (resp.ok) {
    authPasswordInput.value = '';
    await closeTopLayerDialog(authDialog);
    signaling.connect();
  } else {
    authErrorMsg.hidden = false;
    authErrorMsg.textContent = t('口令不正确，请重试', 'Incorrect passcode, please try again');
  }
});

function setTextById(id: string, value: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function setSelectorText(selector: string, value: string): void {
  const el = document.querySelector(selector);
  if (el) el.textContent = value;
}

function applyLocaleToStaticDom(): void {
  const locale = getLocale();
  document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
  document.title = t('SendAny · 星际速递局域网传文件', 'SendAny · Instant LAN P2P File & Message Transfer');

  btnLangToggle.textContent = locale === 'en' ? '中' : 'EN';
  btnLangToggle.title = locale === 'en' ? '切换到中文 / Switch to Chinese' : 'Switch to English / 切换到中文';
  btnLangToggle.setAttribute('aria-label', locale === 'en' ? '切换到中文' : 'Switch to English');

  btnSchemeToggle.title = t('切换浅色 / 深色主题', 'Toggle Light / Dark theme');
  btnSchemeToggle.setAttribute('aria-label', t('切换浅色或深色主题', 'Toggle Light / Dark theme'));

  setTextById('tab-lobby', t('局域网大厅', 'LAN Lobby'));
  setTextById('tab-room', t('私密房间', 'Private Room'));
  setTextById('btn-qr-share', t('扫码加入', 'QR Join'));
  btnRenameSelf.title = t('修改我的设备名称', 'Rename this device');
  if (appGithubLink) {
    appGithubLink.title = t('访问 GitHub 仓库 · deluxebear/sendany', 'Visit GitHub repository · deluxebear/sendany');
    appGithubLink.setAttribute('aria-label', t('GitHub 仓库', 'GitHub Repository'));
  }
  lobbyPanel.setAttribute('aria-label', t('在线终端发现', 'Nearby Online Devices'));
  sessionPanel.setAttribute('aria-label', t('点对点文件与文本会话', 'Peer File & Chat Session'));

  setTextById('incoming-dialog-title', t('收到文件传输请求', 'Incoming File Transfer'));
  setSelectorText('.incoming-auto-check span', t('以后免确认自动接收文件（直接保存到默认下载目录）', 'Auto-accept future files from peers (skip prompt)'));
  setTextById('incoming-reject-btn', t('拒绝', 'Decline'));
  setTextById('incoming-accept-btn', t('同意并保存', 'Accept & Save'));

  setTextById('room-dialog-title', t('私密房间与扫码加入', 'Private Room & QR Join'));
  setSelectorText('#room-join-form label[for="room-code-input"]', t('输入 6 位房间码（仅同房间设备互见）', 'Enter 6-digit room code (isolated room)'));
  roomCodeInput.placeholder = t('例如 839204', 'e.g. 839204');
  setSelectorText('#room-join-form button[type="submit"]', t('进入房间', 'Join Room'));
  setTextById('room-create-btn', t('生成新房间码', 'New Room Code'));
  setTextById('room-back-lobby-btn', t('回到局域网大厅', 'Back to Lobby'));

  setTextById('rename-dialog-title', t('修改本机显示名称', 'Rename This Device'));
  setTextById('rename-random-btn', t('随机换一个', 'Randomize'));
  setTextById('rename-cancel-btn', t('取消', 'Cancel'));
  setSelectorText('#rename-form button[type="submit"]', t('保存名称', 'Save Name'));

  setTextById('auth-dialog-title', t('输入局域网访问口令', 'Enter LAN Passcode'));
  setSelectorText('#auth-dialog .dialog-desc', t('服务端启用了访问口令保护，验证后即可连接点对点会话。', 'This server requires a passcode before joining peer sessions.'));
  setSelectorText('#auth-form button[type="submit"]', t('解锁进入', 'Unlock'));

  setTextById('help-dialog-title', t('HTTPS 证书与直传说明', 'HTTPS Certificate & Transfer Guide'));
  setSelectorText(
    '#help-dialog .dialog-desc',
    t(
      '顶部按钮可设置默认发起或偏好通道：默认「⚡ 高速中转」经中转服务器 HTTPS/TCP 内存零落盘流式管道转发（≤8 MB 内存背压、0 字节落盘），吃满 Wi-Fi 带宽；「🔗 纯 P2P」仅走 WebRTC 端到端直连，文件不经过中转服务器。每次接收文件时，接收弹窗会明确显示对方提议的通道，若对方请求高速中转，接收方也可当场改用「🔗 纯 P2P」接收。',
      'The topbar pill sets your default transfer mode: "⚡ LAN Relay" streams zero-disk over the local HTTPS server for maximum Wi-Fi speed; "🔗 Pure P2P" sends directly over WebRTC without any relay server. Receivers can always confirm or downgrade Relay offers to Pure P2P before accepting.',
    ),
  );
  setSelectorText('#help-ca-section a[href="/ca.crt"]', t('下载本地根证书 (sendany-ca.crt)', 'Download Local Root CA (sendany-ca.crt)'));
  setSelectorText(
    '#help-ca-section .panel-subtitle',
    t(
      '在系统信任一次本地根证书后，即可消除浏览器安全警告、解锁本地高速落盘与地址栏 PWA 一键安装。',
      'Trust the local CA once in your OS to remove HTTPS warnings and unlock direct disk saving and PWA install.',
    ),
  );
  setTextById('help-ok-btn', t('知道了', 'Got it'));
  setTextById('image-preview-title', t('图片预览', 'Image Preview'));
}

// Scheme & Sound controls
function syncAppearanceControls(): void {
  const scheme = themeManager.getScheme();
  btnSchemeToggle.innerHTML = renderSchemeIconSvg(scheme);
  btnSchemeToggle.setAttribute('aria-pressed', scheme === 'dark' ? 'true' : 'false');
  lobbyView.setAppearance(scheme);
  sessionView.setAppearance(scheme);
}

function syncSoundButton(): void {
  const on = sound.isEnabled();
  btnSoundToggle.innerHTML = renderSoundIconSvg(on);
  btnSoundToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
  btnSoundToggle.title = on ? t('点击静音提示音', 'Mute sound effects') : t('点击开启提示音', 'Enable sound effects');
}

function syncTransportModeButton(): void {
  const isLan = transportMode === 'lan-stream';
  btnTransportMode.dataset.mode = transportMode;
  btnTransportMode.setAttribute('aria-pressed', isLan ? 'true' : 'false');
  const iconEl = btnTransportMode.querySelector('.transport-pill-icon');
  const labelEl = btnTransportMode.querySelector('.transport-pill-label');
  if (iconEl) iconEl.textContent = isLan ? '⚡' : '🔗';
  if (labelEl) labelEl.textContent = isLan ? t('高速中转', 'LAN Relay') : t('纯 P2P', 'Pure P2P');
  btnTransportMode.title = isLan
    ? t(
        '当前偏好：局域网高速中转（接收方同意时也可确认或改用纯 P2P）· 点击切换为纯 WebRTC P2P',
        'Prefer LAN Relay (receiver can also downgrade to Pure P2P) · Click to switch to Pure P2P',
      )
    : t(
        '当前偏好：纯 WebRTC P2P（发起直传或接收时自动预选纯 P2P，文件不经过中转服务器）· 点击切换为高速中转',
        'Prefer Pure WebRTC P2P (files never touch relay server) · Click to switch to LAN Relay',
      );
  lobbyView.setTransportMode(transportMode);
}

function syncAutoAcceptButton(): void {
  btnAutoAccept.dataset.enabled = autoAccept ? 'true' : 'false';
  btnAutoAccept.setAttribute('aria-pressed', autoAccept ? 'true' : 'false');
  const iconEl = btnAutoAccept.querySelector('.auto-accept-icon');
  const labelEl = btnAutoAccept.querySelector('.auto-accept-label');
  if (iconEl) iconEl.textContent = autoAccept ? '📥' : '🛡️';
  if (labelEl) labelEl.textContent = autoAccept ? t('自动接收', 'Auto') : t('确认接收', 'Confirm');
  btnAutoAccept.title = autoAccept
    ? t('当前：免确认自动接收来件并直接保存 · 点击恢复弹窗确认', 'Auto-Accept ON: incoming files save automatically · Click to require confirmation')
    : t('当前：收到文件时弹窗确认 · 点击开启免确认自动接收', 'Confirm ON: prompt before saving · Click to enable Auto-Accept');
}

function setAutoAccept(next: boolean, announce = true): void {
  autoAccept = next;
  localStorage.setItem(STORAGE_AUTO_ACCEPT_KEY, next ? 'true' : 'false');
  syncAutoAcceptButton();
  if (announce) {
    void toast.show(
      next
        ? t('已开启「📥 免确认自动接收」，收到文件将自动保存到默认目录', 'Enabled "📥 Auto-Accept": incoming files will save automatically')
        : t('已恢复「🛡️ 接收前弹窗确认」', 'Restored "🛡️ Confirm Before Saving"'),
      'info',
      2800,
    );
  }
}

applyLocaleToStaticDom();
lobbyView.setArcadeStats(arcadeStats.getSnapshot());
syncAppearanceControls();
syncSoundButton();
syncAutoAcceptButton();
syncTransportModeButton();
updateSelfStatusDot(selfStatus);

btnLangToggle.addEventListener('click', () => {
  toggleLocale();
  sound.playToggle();
  applyLocaleToStaticDom();
  syncAppearanceControls();
  syncSoundButton();
  syncTransportModeButton();
  syncAutoAcceptButton();
  updateSelfStatusDot(selfStatus);
  lobbyView.setArcadeStats(arcadeStats.getSnapshot());
  lobbyView.rerenderLocale();
  sessionView.rerenderForLocale();
  refreshViews();
});

btnAutoAccept.addEventListener('click', () => {
  sound.playToggle();
  setAutoAccept(!autoAccept, true);
});

btnTransportMode.addEventListener('click', () => {
  transportMode = transportMode === 'lan-stream' ? 'webrtc' : 'lan-stream';
  localStorage.setItem(STORAGE_TRANSPORT_MODE_KEY, transportMode);
  syncTransportModeButton();
  sound.playToggle();
  void toast.show(
    transportMode === 'lan-stream'
      ? t('已切换为「⚡ 局域网高速中转」（中转服务器内存零落盘满速管道）', 'Switched to "⚡ LAN Relay" (Zero-disk server memory stream)')
      : t('已切换为「🔗 纯 WebRTC P2P」（文件不经过中转服务器）', 'Switched to "🔗 Pure WebRTC P2P" (files never touch relay server)'),
    'info',
    2800,
  );
});

themeManager.onChange(() => {
  syncAppearanceControls();
});

btnSchemeToggle.addEventListener('click', () => {
  themeManager.toggleScheme();
  sound.playToggle();
});

btnSoundToggle.addEventListener('click', () => {
  sound.toggle();
  syncSoundButton();
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

window.addEventListener('paste', (event) => {
  if (event.defaultPrevented) return;
  const targetEl = event.target instanceof Element ? event.target : null;
  if (targetEl?.closest('dialog') || targetEl?.id === 'chat-input') {
    return;
  }

  const selection = collectFromClipboardData(event.clipboardData);
  if (selection.files.length === 0) return;
  event.preventDefault();

  const label = formatTransferTitle(selection.isFolder, selection.rootName, selection.files);

  // 1. Direct paste onto hovered or keyboard-focused peer node
  const hoveredPeerId = lobbyView.getHoveredOrFocusedPeerId();
  if (hoveredPeerId) {
    clearArmedClipboard();
    const peerName = peers.find((p) => p.id === hoveredPeerId)?.name || t('对方设备', 'Peer');
    sound.playTransferStart();
    lobbyView.emitBeamToPeer(hoveredPeerId, lobbyView.getPeerCardElement(hoveredPeerId));
    sendSelectionToPeer(hoveredPeerId, selection);
    void toast.show(t(`已将 ${label} 发往 ${peerName}`, `Sent ${label} to ${peerName}`), 'success', 2600);
    return;
  }

  // 2. If a session dock is open, stage directly into its message composer tray
  if (selectedPeerId && appShell.dataset.sessionOpen === 'true') {
    sessionView.stagePastedFiles(selection);
    void toast.show(
      t('已将粘贴的文件添加到发送栏，按 Enter 立即发送', 'Staged pasted files in composer — press Enter to send'),
      'info',
      2600,
    );
    return;
  }

  // 3. Single peer online: send straight away
  if (peers.length === 1) {
    const onlyPeer = peers[0];
    clearArmedClipboard();
    sound.playTransferStart();
    lobbyView.emitBeamToPeer(onlyPeer.id, lobbyView.getPeerCardElement(onlyPeer.id));
    sendSelectionToPeer(onlyPeer.id, selection);
    void toast.show(t(`已将 ${label} 发往 ${onlyPeer.name}`, `Sent ${label} to ${onlyPeer.name}`), 'success', 2600);
    return;
  }

  // 4. Multiple peers online: arm clipboard selection so user clicks any target node to fire
  if (peers.length > 1) {
    armedClipboardSelection = selection;
    lobbyView.setArmedClipboard(selection);
    sound.playSelect();
    return;
  }

  void toast.show(t('当前暂无其他在线终端，等对方上线后再粘贴发送', 'No other online peers yet — paste after another device joins'), 'warn', 2800);
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && armedClipboardSelection) {
    clearArmedClipboard();
  }
  const isRefreshKey =
    event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r');
  if (isRefreshKey && hasActiveTransfers()) {
    event.preventDefault();
    sound.playTransferAbort();
    void toast.show(
      t('⚠️ 文件传输进行中，已阻止刷新页面；如需离开请先取消传输', '⚠️ Transfer in progress — refresh blocked; cancel transfers first to leave'),
      'warn',
      3200,
    );
  }
});

window.addEventListener('beforeunload', (event) => {
  if (!hasActiveTransfers()) return;
  event.preventDefault();
  event.returnValue = '';
});

document.querySelector('.brand-mark')?.addEventListener('click', (event) => {
  if (hasActiveTransfers()) {
    event.preventDefault();
    sound.playTransferAbort();
    void toast.show(
      t('⚠️ 文件传输进行中，已阻止离开页面；如需离开请先取消传输', '⚠️ Transfer in progress — navigation blocked; cancel transfers first'),
      'warn',
      3200,
    );
  }
});

// Bootstrap
async function bootstrap(): Promise<void> {
  syncRoomTabs();
  refreshViews();

  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      serverConfig = (await res.json()) as ServerConfig;
      if (appVersionLabel && serverConfig.version) {
        appVersionLabel.textContent = `v${serverConfig.version.replace(/^v/i, '')}`;
      }
      helpCaSection.hidden = !serverConfig.hasLocalCa;
    }
  } catch {
    // fallback to defaults
  }

  if (serverConfig.requiresAuth && !serverConfig.authenticated) {
    authDialog.showModal();
  } else {
    signaling.connect();
  }
}

window.addEventListener('pagehide', () => {
  receiver.cleanupCompletedCaches();
  signaling.disconnect();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    signaling.connect();
  }
});
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_NAME_KEY && event.newValue) {
    const next = event.newValue.trim();
    if (next && next !== myName) {
      myName = next;
      selfNameLabel.textContent = next;
      refreshViews();
    }
  }
});

void bootstrap();
