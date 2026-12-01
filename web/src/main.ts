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
import { renderInstallIconSvg, renderSchemeIconSvg, renderSoundIconSvg } from './ui/icons';
import { LobbyView } from './ui/lobby';
import { renderQrSvg } from './ui/qr';
import { SessionView, type ChatMessageItem } from './ui/session';
import { ArcadeStatsManager } from './ui/arcade-stats';
import { SoundEngine } from './ui/sound';
import { ThemeManager, type ThemeStyle } from './ui/theme';
import { ToastManager } from './ui/toast';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const STORAGE_NAME_KEY = 'sendany_device_name';
const STORAGE_ROOM_KEY = 'sendany_last_room';
const STORAGE_CLIENT_ID_KEY = 'sendany_client_id';
const STORAGE_TRANSPORT_MODE_KEY = 'sendany_transport_mode';

const toast = new ToastManager();
const themeManager = new ThemeManager();
const sound = new SoundEngine();
const arcadeStats = new ArcadeStatsManager();
const transferPeakSpeeds = new Map<string, number>();
const rewardedTransfers = new Set<string>();
const rewardTextByTransfer = new Map<string, string>();

const appShell = document.getElementById('app-shell')!;
const lobbyPanel = document.getElementById('lobby-panel')!;
const sessionPanel = document.getElementById('session-panel')!;
const selfNameLabel = document.getElementById('self-name-label')!;
const selfOnlineDot = document.getElementById('self-online-dot')!;
const btnRenameSelf = document.getElementById('btn-rename-self') as HTMLButtonElement;
const tabLobby = document.getElementById('tab-lobby')!;
const tabRoom = document.getElementById('tab-room')!;
const btnInstall = document.getElementById('btn-install-app') as HTMLButtonElement;
const btnSchemeToggle = document.getElementById('btn-scheme-toggle') as HTMLButtonElement;
const btnSoundToggle = document.getElementById('btn-sound-toggle') as HTMLButtonElement;
const btnTransportMode = document.getElementById('btn-transport-mode') as HTMLButtonElement;
const themeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-theme-pick]'));

// Dialog elements
const incomingDialog = document.getElementById('incoming-dialog') as HTMLDialogElement;
const incomingDesc = document.getElementById('incoming-dialog-desc')!;
const incomingAcceptBtn = document.getElementById('incoming-accept-btn') as HTMLButtonElement;
const incomingRejectBtn = document.getElementById('incoming-reject-btn') as HTMLButtonElement;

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
const iosInstallDialog = document.getElementById('ios-install-dialog') as HTMLDialogElement;
const pwaInstallDialog = document.getElementById('pwa-install-dialog') as HTMLDialogElement;
const pwaInstallStatusDesc = document.getElementById('pwa-install-status-desc')!;
const pwaInstallSteps = document.getElementById('pwa-install-steps')!;
const pwaDownloadCaLink = document.getElementById('pwa-download-ca-link') as HTMLAnchorElement;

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
const rtcSnapshots = new Map<string, PeerConnectionSnapshot>();
const chatByPeer = new Map<string, ChatMessageItem[]>();
const pendingOfferQueue: TransferProgressSnapshot[] = [];
let activeIncomingTransferId: string | null = null;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let swReady = false;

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
  if (!transport) return;
  const q = queuedSelections.get(peerId);
  if (!q || q.length === 0) return;
  while (q.length > 0) {
    const sel = q.shift()!;
    sender.startBatch(transport, sel.files, sel.isFolder, sel.rootName, transportMode);
  }
}

const lobbyView = new LobbyView(lobbyPanel, {
  onSelectPeer: (peerId) => {
    if (armedClipboardSelection) {
      const pending = armedClipboardSelection;
      clearArmedClipboard();
      sound.playLaunch(themeManager.getTheme());
      lobbyView.emitBeamToPeer(peerId, lobbyView.getPeerCardElement(peerId));
      sendSelectionToPeer(peerId, pending);
      return;
    }
    sound.playSelect(themeManager.getTheme());
    selectedPeerId = peerId;
    appShell.dataset.sessionOpen = 'true';
    appShell.dataset.mobileView = 'session';
    rtc.ensureConnected(peerId);
    lobbyView.setSelectedPeer(peerId);
    refreshSessionView();
  },
  onDropFilesOnPeer: (peerId, selection, targetEl) => {
    clearArmedClipboard();
    sound.playLaunch(themeManager.getTheme());
    lobbyView.emitBeamToPeer(peerId, targetEl);
    sendSelectionToPeer(peerId, selection);
  },
  onOpenRoomQr: () => openRoomQrModal(),
  onLeaveRoom: () => switchRoom('lobby'),
  onClickSelf: () => openRenameModal(),
  onClickRelayHub: () => helpDialog.showModal(),
  onHoverPeer: () => sound.playHoverLock(themeManager.getTheme()),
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
    sound.playLaunch(themeManager.getTheme());
    lobbyView.emitBeamToPeer(peerId, anchorEl);
    sendSelectionToPeer(peerId, selection);
  },
  onSendText: (peerId, text) => {
    sound.playLaunch(themeManager.getTheme());
    lobbyView.emitBeamToPeer(peerId);
    sendTextToPeer(peerId, text);
  },
  onAcceptTransfer: (transferId) => {
    void receiver.acceptOffer(transferId);
  },
  onRejectTransfer: (transferId) => {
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
    void toast.show('文本已复制到剪贴板', 'success', 2200);
  },
  onTransferCompleted: (peerId, transferId) => {
    sound.playComplete(themeManager.getTheme());
    lobbyView.emitArrival(peerId, rewardTextByTransfer.get(transferId));
  },
  getPeerTargetElement: (peerId) => lobbyView.getPeerCardElement(peerId),
});

function sendSelectionToPeer(peerId: string, selection: CollectedSelection): void {
  selectedPeerId = peerId;
  appShell.dataset.sessionOpen = 'true';
  appShell.dataset.mobileView = 'session';
  lobbyView.setSelectedPeer(peerId);

  const transport = rtc.ensureConnected(peerId);
  const state = rtc.getState(peerId).state;
  if (state === 'connected') {
    sender.startBatch(transport, selection.files, selection.isFolder, selection.rootName, transportMode);
  } else {
    const list = queuedSelections.get(peerId) ?? [];
    list.push(selection);
    queuedSelections.set(peerId, list);
    void toast.show('正在建立连接，连通后将自动发起文件请求', 'info', 3000);
  }
  refreshSessionView();
}

function sendTextToPeer(peerId: string, text: string): void {
  const transport = rtc.ensureConnected(peerId);
  const id = crypto.randomUUID();
  const sentAt = Date.now();
  try {
    transport.sendControl({ type: 'text', id, text, sentAt });
    const list = chatByPeer.get(peerId) ?? [];
    list.push({ id, peerId, fromSelf: true, text, sentAt, isNew: true });
    chatByPeer.set(peerId, list);
    refreshSessionView();
  } catch {
    void toast.show('P2P 直连尚未就绪，请稍候再试', 'warn', 2800);
  }
}

function handlePeerControl(transport: PeerTransport, msg: ControlMessage): void {
  if (msg.type === 'text') {
    const list = chatByPeer.get(transport.peerId) ?? [];
    list.push({
      id: msg.id,
      peerId: transport.peerId,
      fromSelf: false,
      text: msg.text,
      sentAt: msg.sentAt,
      isNew: true,
    });
    chatByPeer.set(transport.peerId, list);
    if (selectedPeerId !== transport.peerId) {
      const peerName = peers.find((p) => p.id === transport.peerId)?.name || '对方';
      void toast.show(`收到来自 ${peerName} 的消息`, 'info', 3600);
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
  if (incomingDialog.open || pendingOfferQueue.length === 0) return;
  const offer = pendingOfferQueue.shift()!;
  activeIncomingTransferId = offer.transferId;
  const senderName = peers.find((p) => p.id === offer.peerId)?.name || '局域网设备';
  const viaLabel = offer.transportMode === 'lan-stream' ? '局域网高速中转（中转服务器内存零落盘）' : '纯 WebRTC 点对点直连';
  incomingDesc.textContent = `${senderName} 想通过${viaLabel}向你发送「${offer.title}」（共 ${formatBytes(offer.totalBytes)}）。`;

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
  const combinedTransfers = [
    ...sender.getJobsForPeer(peer.id),
    ...receiver.getJobsForPeer(peer.id),
  ];
  const msgs = chatByPeer.get(peer.id) ?? [];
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
      ? '已联机 · 点击修改设备名称'
      : status === 'connecting' || status === 'reconnecting'
        ? '正在连接信令服务 · 点击修改设备名称'
        : '未联机 · 点击修改设备名称';
  btnRenameSelf.title = label;
  lobbyView.setSelfInfo(myName, deviceType, status);
}

function openRenameModal(): void {
  renameInput.value = myName;
  renameDialog.showModal();
  renameInput.select();
}

function switchRoom(room: string): void {
  const normalized = room === 'lobby' ? 'lobby' : room.trim().toUpperCase();
  if (!normalized || normalized === currentRoom) return;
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
  if (snap.status === 'completed' && !rewardedTransfers.has(snap.transferId)) {
    rewardedTransfers.add(snap.transferId);
    const peak = Math.max(snap.speedBps, transferPeakSpeeds.get(snap.transferId) ?? 0);
    const reward = arcadeStats.recordMissionComplete(snap.totalBytes, peak);
    const snapStats = arcadeStats.getSnapshot();
    const rewardLabel = `★ +${reward.earnedXp} XP · ${reward.grade}`;
    rewardTextByTransfer.set(snap.transferId, rewardLabel);
    lobbyView.setArcadeStats(snapStats);

    if (themeManager.getTheme() === 'arcade') {
      if (selectedPeerId !== snap.peerId) {
        sound.playComplete('arcade');
        lobbyView.emitArrival(snap.peerId, rewardLabel);
      }
      if (reward.leveledUp) {
        sound.playLevelUp();
        void toast.show(`🎉 升级！Lv.${reward.newLevel} ${snapStats.rankTitle}`, 'success', 3600);
      }
    }
  }
  refreshSessionView();
}

// Wire transfer listeners
sender.onUpdate((snap) => handleTransferProgressUpdate(snap));
receiver.onUpdate((snap) => handleTransferProgressUpdate(snap));
receiver.onIncomingOffer((snap) => {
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
        sound.playPeerJoin(themeManager.getTheme());
        refreshViews();
      }
      break;
    case 'peer_left':
      peers = peers.filter((p) => p.id !== ev.peerId);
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
        void toast.show('本设备已在另一个标签页或窗口打开，当前页面已断开避免重复显示', 'warn', 0);
      } else if (ev.status === 'reconnecting') {
        void toast.show('信令连接断开，正在自动重连...', 'warn', 2600);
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
wireDialogEnhancements(iosInstallDialog);
wireDialogEnhancements(pwaInstallDialog);

incomingAcceptBtn.addEventListener('click', () => {
  const tid = activeIncomingTransferId;
  if (tid) void receiver.acceptOffer(tid);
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
  void toast.show(`已创建私密房间 ${code}`, 'success', 3000);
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
    void toast.show('本机名称已更新', 'success', 2200);
  }
});

document.getElementById('btn-help')?.addEventListener('click', () => helpDialog.showModal());
document.getElementById('help-dialog-close')?.addEventListener('click', () => void closeTopLayerDialog(helpDialog));
document.getElementById('help-ok-btn')?.addEventListener('click', () => void closeTopLayerDialog(helpDialog));

document.getElementById('ios-install-close')?.addEventListener('click', () => void closeTopLayerDialog(iosInstallDialog));
document.getElementById('ios-install-ok')?.addEventListener('click', () => void closeTopLayerDialog(iosInstallDialog));
document.getElementById('pwa-install-close')?.addEventListener('click', () => void closeTopLayerDialog(pwaInstallDialog));
document.getElementById('pwa-install-ok')?.addEventListener('click', () => void closeTopLayerDialog(pwaInstallDialog));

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
    authErrorMsg.textContent = '口令不正确，请重试';
  }
});

// Theme, Scheme & Sound controls
function syncAppearanceControls(): void {
  const theme = themeManager.getTheme();
  const scheme = themeManager.getScheme();
  for (const btn of themeButtons) {
    btn.setAttribute('aria-checked', btn.dataset.themePick === theme ? 'true' : 'false');
  }
  btnSchemeToggle.innerHTML = renderSchemeIconSvg(scheme);
  btnSchemeToggle.setAttribute('aria-pressed', scheme === 'dark' ? 'true' : 'false');
  lobbyView.setAppearance(theme, scheme);
  sessionView.setAppearance(theme, scheme);
}

function syncSoundButton(): void {
  const on = sound.isEnabled();
  btnSoundToggle.innerHTML = renderSoundIconSvg(on);
  btnSoundToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
  btnSoundToggle.title = on ? '点击静音提示音' : '点击开启提示音';
}

function syncTransportModeButton(): void {
  const isLan = transportMode === 'lan-stream';
  btnTransportMode.dataset.mode = transportMode;
  btnTransportMode.setAttribute('aria-pressed', isLan ? 'true' : 'false');
  const iconEl = btnTransportMode.querySelector('.transport-pill-icon');
  const labelEl = btnTransportMode.querySelector('.transport-pill-label');
  if (iconEl) iconEl.textContent = isLan ? '⚡' : '🔗';
  if (labelEl) labelEl.textContent = isLan ? '高速中转' : '纯 P2P';
  btnTransportMode.title = isLan
    ? '当前：局域网高速中转（中转服务器 HTTPS 内存零落盘流式管道，吃满 Wi-Fi 带宽）· 点击切换为纯 WebRTC P2P'
    : '当前：纯 WebRTC P2P（文件不经过中转服务器）· 点击切换为局域网高速中转';
  lobbyView.setTransportMode(transportMode);
}

lobbyView.setArcadeStats(arcadeStats.getSnapshot());
syncAppearanceControls();
syncSoundButton();
syncTransportModeButton();

btnTransportMode.addEventListener('click', () => {
  transportMode = transportMode === 'lan-stream' ? 'webrtc' : 'lan-stream';
  localStorage.setItem(STORAGE_TRANSPORT_MODE_KEY, transportMode);
  syncTransportModeButton();
  sound.playThemeSwitch();
  void toast.show(
    transportMode === 'lan-stream'
      ? '已切换为「⚡ 局域网高速中转」（中转服务器内存零落盘满速管道）'
      : '已切换为「🔗 纯 WebRTC P2P」（文件不经过中转服务器）',
    'info',
    2800,
  );
});

themeManager.onChange(() => {
  syncAppearanceControls();
});

for (const btn of themeButtons) {
  btn.addEventListener('click', () => {
    const next = btn.dataset.themePick as ThemeStyle | undefined;
    if (!next) return;
    themeManager.setTheme(next);
    sound.playThemeSwitch();
  });
}

btnSchemeToggle.addEventListener('click', () => {
  themeManager.toggleScheme();
  sound.playThemeSwitch();
});

btnSoundToggle.addEventListener('click', () => {
  sound.toggle();
  syncSoundButton();
});

// PWA installability (always visible outside standalone mode with smart fallback guidance)
const isStandalone =
  window.matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isIosSafari =
  /iphone|ipad|ipod/i.test(navigator.userAgent) &&
  /safari/i.test(navigator.userAgent) &&
  !/crios|fxios/i.test(navigator.userAgent);

btnInstall.innerHTML = `${renderInstallIconSvg()}<span class="install-btn-label">安装应用</span>`;
btnInstall.hidden = isStandalone;

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  deferredInstallPrompt = event as BeforeInstallPromptEvent;
  if (!isStandalone) {
    btnInstall.hidden = false;
  }
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  btnInstall.hidden = true;
  void toast.show('SendAny 已安装到设备桌面', 'success', 3000);
});

function openSmartInstallDialog(): void {
  pwaDownloadCaLink.hidden = !serverConfig.hasLocalCa;
  if (!swReady && serverConfig.tlsEnabled) {
    pwaInstallStatusDesc.textContent =
      '当前浏览器尚未信任本地 HTTPS 根证书，浏览器已自动隐藏原生一键安装图标。完成下方一步信任后刷新即可一键安装为桌面应用：';
    pwaInstallSteps.innerHTML = `
      <div class="pwa-guide-item">
        <strong>1. 下载并信任本地根证书</strong>
        <p class="panel-subtitle">点击下方「下载本地根证书」后，按对应系统设为受信任根证书（Linux Arch 可运行 <code>sudo trust anchor --store ~/.config/sendany/certs/ca-cert.pem</code>）。</p>
      </div>
      <div class="pwa-guide-item">
        <strong>2. 重启浏览器重新打开本页</strong>
        <p class="panel-subtitle">地址栏安全锁恢复正常后，点击本按钮或浏览器地址栏右侧安装图标即可直接安装到桌面/应用启动器。</p>
      </div>
    `;
  } else {
    pwaInstallStatusDesc.textContent =
      '已就绪！如果你的浏览器未弹出自动安装框，可直接通过浏览器菜单将 SendAny 安装为独立应用：';
    pwaInstallSteps.innerHTML = `
      <div class="pwa-guide-item">
        <strong>Chrome / Edge 桌面端</strong>
        <p class="panel-subtitle">点击地址栏右侧的「安装」图标，或点击右上角菜单「投放、保存和分享 → 安装 SendAny」。</p>
      </div>
      <div class="pwa-guide-item">
        <strong>Android / 移动浏览器</strong>
        <p class="panel-subtitle">点击浏览器右上角菜单，选择「添加到主屏幕 / 安装应用」。</p>
      </div>
    `;
  }
  pwaInstallDialog.showModal();
}

btnInstall.addEventListener('click', async () => {
  if (deferredInstallPrompt) {
    await deferredInstallPrompt.prompt();
    const res = await deferredInstallPrompt.userChoice;
    if (res.outcome === 'accepted') {
      btnInstall.hidden = true;
    }
    deferredInstallPrompt = null;
  } else if (isIosSafari) {
    iosInstallDialog.showModal();
  } else {
    openSmartInstallDialog();
  }
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => {
        swReady = true;
      })
      .catch(() => {
        swReady = false;
      });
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

  const label =
    selection.files.length === 1
      ? selection.files[0].name
      : `${selection.files[0].name} 等 ${selection.files.length} 个文件`;

  // 1. Direct paste onto hovered or keyboard-focused peer node
  const hoveredPeerId = lobbyView.getHoveredOrFocusedPeerId();
  if (hoveredPeerId) {
    clearArmedClipboard();
    const peerName = peers.find((p) => p.id === hoveredPeerId)?.name || '对方设备';
    sound.playLaunch(themeManager.getTheme());
    lobbyView.emitBeamToPeer(hoveredPeerId, lobbyView.getPeerCardElement(hoveredPeerId));
    sendSelectionToPeer(hoveredPeerId, selection);
    void toast.show(`已将 ${label} 发往 ${peerName}`, 'success', 2600);
    return;
  }

  // 2. If a session dock is open, stage directly into its message composer tray
  if (selectedPeerId && appShell.dataset.sessionOpen === 'true') {
    sessionView.stagePastedFiles(selection);
    void toast.show('已将粘贴的文件添加到发送栏，按 Enter 立即发送', 'info', 2600);
    return;
  }

  // 3. Single peer online: send straight away
  if (peers.length === 1) {
    const onlyPeer = peers[0];
    clearArmedClipboard();
    sound.playLaunch(themeManager.getTheme());
    lobbyView.emitBeamToPeer(onlyPeer.id, lobbyView.getPeerCardElement(onlyPeer.id));
    sendSelectionToPeer(onlyPeer.id, selection);
    void toast.show(`已将 ${label} 发往 ${onlyPeer.name}`, 'success', 2600);
    return;
  }

  // 4. Multiple peers online: arm clipboard selection so user clicks any target node to fire
  if (peers.length > 1) {
    armedClipboardSelection = selection;
    lobbyView.setArmedClipboard(selection);
    sound.playSelect(themeManager.getTheme());
    return;
  }

  void toast.show('当前暂无其他在线终端，等对方上线后再粘贴发送', 'warn', 2800);
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && armedClipboardSelection) {
    clearArmedClipboard();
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
  signaling.disconnect();
});
window.addEventListener('beforeunload', () => {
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
