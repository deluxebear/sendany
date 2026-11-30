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
import type { CollectedSelection } from './transfer/folder-reader';
import { formatBytes, type ControlMessage, type TransferProgressSnapshot } from './transfer/protocol';
import { TransferReceiver } from './transfer/receiver';
import { TransferSender, type PeerTransport } from './transfer/sender';
import { closeTopLayerDialog, wireDialogEnhancements } from './ui/dialog';
import { LobbyView } from './ui/lobby';
import { renderQrSvg } from './ui/qr';
import { SessionView, type ChatMessageItem } from './ui/session';
import { ToastManager } from './ui/toast';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const STORAGE_NAME_KEY = 'sendany_device_name';
const STORAGE_ROOM_KEY = 'sendany_last_room';
const STORAGE_CLIENT_ID_KEY = 'sendany_client_id';

const toast = new ToastManager();
const appShell = document.getElementById('app-shell')!;
const lobbyPanel = document.getElementById('lobby-panel')!;
const sessionPanel = document.getElementById('session-panel')!;
const selfNameLabel = document.getElementById('self-name-label')!;
const selfOnlineDot = document.getElementById('self-online-dot')!;
const btnRenameSelf = document.getElementById('btn-rename-self') as HTMLButtonElement;
const tabLobby = document.getElementById('tab-lobby')!;
const tabRoom = document.getElementById('tab-room')!;
const btnInstall = document.getElementById('btn-install-app') as HTMLButtonElement;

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
let peers: PeerInfo[] = [];
let selectedPeerId: string | null = null;
const rtcSnapshots = new Map<string, PeerConnectionSnapshot>();
const chatByPeer = new Map<string, ChatMessageItem[]>();
const pendingOfferQueue: TransferProgressSnapshot[] = [];
let activeIncomingTransferId: string | null = null;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;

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

function flushQueuedSends(peerId: string): void {
  const transport = rtc.getTransport(peerId);
  if (!transport) return;
  const q = queuedSelections.get(peerId);
  if (!q || q.length === 0) return;
  while (q.length > 0) {
    const sel = q.shift()!;
    sender.startBatch(transport, sel.files, sel.isFolder, sel.rootName);
  }
}

const lobbyView = new LobbyView(lobbyPanel, {
  onSelectPeer: (peerId) => {
    selectedPeerId = peerId;
    appShell.dataset.mobileView = 'session';
    rtc.ensureConnected(peerId);
    lobbyView.setSelectedPeer(peerId);
    refreshSessionView();
  },
  onDropFilesOnPeer: (peerId, selection) => {
    sendSelectionToPeer(peerId, selection);
  },
  onOpenRoomQr: () => openRoomQrModal(),
  onLeaveRoom: () => switchRoom('lobby'),
});

const sessionView = new SessionView(sessionPanel, {
  onBackMobile: () => {
    appShell.dataset.mobileView = 'lobby';
  },
  onRetryConnect: (peerId) => {
    rtc.retryPeer(peerId);
  },
  onSendSelection: (peerId, selection) => {
    sendSelectionToPeer(peerId, selection);
  },
  onSendText: (peerId, text) => {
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
  getPeerTargetElement: (peerId) => lobbyView.getPeerCardElement(peerId),
});

function sendSelectionToPeer(peerId: string, selection: CollectedSelection): void {
  selectedPeerId = peerId;
  appShell.dataset.mobileView = 'session';
  lobbyView.setSelectedPeer(peerId);

  const transport = rtc.ensureConnected(peerId);
  const state = rtc.getState(peerId).state;
  if (state === 'connected') {
    sender.startBatch(transport, selection.files, selection.isFolder, selection.rootName);
  } else {
    const list = queuedSelections.get(peerId) ?? [];
    list.push(selection);
    queuedSelections.set(peerId, list);
    void toast.show('正在建立点对点连接，连通后将自动发起文件请求', 'info', 3000);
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
  incomingDesc.textContent = `${senderName} 想通过点对点直传向你发送「${offer.title}」（共 ${formatBytes(offer.totalBytes)}）。`;

  selectedPeerId = offer.peerId;
  appShell.dataset.mobileView = 'session';
  lobbyView.setSelectedPeer(offer.peerId);
  refreshSessionView();
  incomingDialog.showModal();
}

function refreshSessionView(): void {
  const peer = peers.find((p) => p.id === selectedPeerId) ?? null;
  if (!peer) {
    sessionView.setSessionData(null, null, [], []);
    return;
  }
  const rtcSnap = rtcSnapshots.get(peer.id) ?? rtc.getState(peer.id);
  const combinedTransfers = [
    ...sender.getJobsForPeer(peer.id),
    ...receiver.getJobsForPeer(peer.id),
  ];
  const msgs = chatByPeer.get(peer.id) ?? [];
  sessionView.setSessionData(peer, rtcSnap, combinedTransfers, msgs);
}

function refreshViews(): void {
  lobbyView.setRoom(currentRoom);
  lobbyView.setPeers(peers);
  refreshSessionView();
}

function updateSelfStatusDot(status: string): void {
  selfOnlineDot.dataset.status = status;
  const label =
    status === 'connected'
      ? '已联机 · 点击修改设备名称'
      : status === 'connecting' || status === 'reconnecting'
        ? '正在连接信令服务 · 点击修改设备名称'
        : '未联机 · 点击修改设备名称';
  btnRenameSelf.title = label;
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
  rtc.closeAll();
  selectedPeerId = null;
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

// Wire transfer listeners
sender.onUpdate(() => refreshSessionView());
receiver.onUpdate(() => refreshSessionView());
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
        refreshViews();
      }
      break;
    case 'peer_left':
      peers = peers.filter((p) => p.id !== ev.peerId);
      rtc.closePeer(ev.peerId);
      if (selectedPeerId === ev.peerId) {
        selectedPeerId = null;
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

// PWA installability
const isStandalone =
  window.matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;
const isIosSafari =
  /iphone|ipad|ipod/i.test(navigator.userAgent) &&
  /safari/i.test(navigator.userAgent) &&
  !/crios|fxios/i.test(navigator.userAgent);

if (!isStandalone && isIosSafari) {
  btnInstall.hidden = false;
}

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
  }
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}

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
