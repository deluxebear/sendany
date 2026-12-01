import { ControlChunkAssembler, splitControlPayload, type ControlMessage } from '../transfer/protocol';
import type { PeerTransport } from '../transfer/sender';
import { t } from '../ui/i18n';
import type { SignalEnvelope, SignalingClient } from './signaling';

export type PeerRtcState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

export interface PeerConnectionSnapshot {
  peerId: string;
  state: PeerRtcState;
  diagnostic?: string;
  candidateTypes: string[];
}

export const FILE_CHANNEL_COUNT = 4;

interface ManagedPeer {
  peerId: string;
  pc: RTCPeerConnection;
  controlChannel: RTCDataChannel | null;
  fileChannels: (RTCDataChannel | null)[];
  controlAssembler: ControlChunkAssembler;
  signalQueue: Promise<void>;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  state: PeerRtcState;
  candidateTypes: Set<string>;
  diagnostic?: string;
  connectTimeoutTimer: number | null;
  iceRestartTimer: number | null;
  transport: PeerTransport;
}

export interface RtcHandlers {
  onControlMessage: (transport: PeerTransport, msg: ControlMessage) => void;
  onBinaryChunk: (peerId: string, data: ArrayBuffer) => void;
  onPeerConnected: (transport: PeerTransport) => void;
  onPeerDisconnected: (peerId: string) => void;
  onStateChange: (snap: PeerConnectionSnapshot) => void;
}

export class RtcManager {
  private selfId = '';
  private iceServers: RTCIceServer[] = [];
  private readonly peers = new Map<string, ManagedPeer>();

  constructor(
    private readonly signaling: SignalingClient,
    private readonly handlers: RtcHandlers,
  ) {}

  setIdentity(selfId: string, iceServers: RTCIceServer[]): void {
    this.selfId = selfId;
    this.iceServers = iceServers;
  }

  getTransport(peerId: string): PeerTransport | null {
    return this.peers.get(peerId)?.transport ?? null;
  }

  getState(peerId: string): PeerConnectionSnapshot {
    const entry = this.peers.get(peerId);
    if (!entry) {
      return { peerId, state: 'idle', candidateTypes: [] };
    }
    return {
      peerId,
      state: entry.state,
      diagnostic: entry.diagnostic,
      candidateTypes: Array.from(entry.candidateTypes),
    };
  }

  ensureConnected(peerId: string): PeerTransport {
    const existing = this.peers.get(peerId);
    if (existing && existing.state !== 'failed') {
      return existing.transport;
    }
    if (existing) {
      this.closePeer(peerId);
    }
    return this.createPeer(peerId).transport;
  }

  retryPeer(peerId: string): void {
    this.closePeer(peerId);
    this.createPeer(peerId);
  }

  closePeer(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    this.clearConnectTimers(entry);
    try {
      entry.controlChannel?.close();
      for (const ch of entry.fileChannels) {
        ch?.close();
      }
      entry.pc.close();
    } catch {
      // ignore
    }
    this.peers.delete(peerId);
    this.handlers.onStateChange({ peerId, state: 'idle', candidateTypes: [] });
  }

  closeAll(): void {
    for (const peerId of Array.from(this.peers.keys())) {
      this.closePeer(peerId);
    }
  }

  handleSignal(from: string, payload: SignalEnvelope): Promise<void> {
    let entry = this.peers.get(from);
    if (!entry) {
      entry = this.createPeer(from);
    }

    const run = async () => {
      const current = this.peers.get(from);
      if (!current) return;
      const { pc } = current;

      if (payload.kind === 'description') {
        const description = payload.description;
        const readyForOffer =
          !current.makingOffer &&
          (pc.signalingState === 'stable' || current.isSettingRemoteAnswerPending);
        const offerCollision = description.type === 'offer' && !readyForOffer;

        current.ignoreOffer = !current.polite && offerCollision;
        if (current.ignoreOffer) return;

        current.isSettingRemoteAnswerPending = description.type === 'answer';
        await pc.setRemoteDescription(description);
        current.isSettingRemoteAnswerPending = false;

        if (description.type === 'offer') {
          await pc.setLocalDescription();
          if (pc.localDescription) {
            this.signaling.sendSignal(from, {
              kind: 'description',
              description: pc.localDescription.toJSON(),
            });
          }
        }
        return;
      }

      if (payload.kind === 'candidate') {
        try {
          await pc.addIceCandidate(payload.candidate);
        } catch (err) {
          if (!current.ignoreOffer) {
            console.warn('Failed to add ICE candidate:', err);
          }
        }
      }
    };

    entry.signalQueue = entry.signalQueue.then(run).catch((err) => {
      console.warn('Signaling step failed:', err);
    });
    return entry.signalQueue;
  }

  private createPeer(peerId: string): ManagedPeer {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 2,
    });

    const polite = this.selfId !== '' && this.selfId < peerId;
    const entry: ManagedPeer = {
      peerId,
      pc,
      controlChannel: null,
      fileChannels: new Array<RTCDataChannel | null>(FILE_CHANNEL_COUNT).fill(null),
      controlAssembler: new ControlChunkAssembler(),
      signalQueue: Promise.resolve(),
      polite,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      state: 'connecting',
      candidateTypes: new Set(),
      connectTimeoutTimer: null,
      iceRestartTimer: null,
      transport: {
        peerId,
        sendControl: (msg: ControlMessage) => {
          const ch = entry.controlChannel;
          if (!ch || ch.readyState !== 'open') {
            throw new Error(t('P2P 控制通道尚未就绪', 'P2P control channel is not ready'));
          }
          const frames = splitControlPayload(JSON.stringify(msg));
          for (const frame of frames) {
            ch.send(frame);
          }
        },
        getFileChannels: () =>
          entry.fileChannels.filter((ch): ch is RTCDataChannel => ch !== null && ch.readyState === 'open'),
        getBufferedAmount: () => {
          let total = 0;
          for (const ch of entry.fileChannels) {
            if (ch && ch.readyState === 'open') {
              total += ch.bufferedAmount;
            }
          }
          return total;
        },
        getMaxMessageSize: () => pc.sctp?.maxMessageSize || 65536,
      },
    };

    this.peers.set(peerId, entry);
    this.emitState(entry);

    entry.connectTimeoutTimer = window.setTimeout(() => {
      if (entry.state === 'connecting') {
        entry.state = 'failed';
        entry.diagnostic = this.buildDiagnostic(entry);
        this.emitState(entry);
      }
    }, 12_000);

    entry.iceRestartTimer = window.setTimeout(() => {
      entry.iceRestartTimer = null;
      if (
        entry.state === 'connecting' &&
        pc.signalingState === 'stable' &&
        !this.areChannelsOpen(entry)
      ) {
        try {
          pc.restartIce();
        } catch {
          // ignore if closed
        }
      }
    }, entry.polite ? 6_000 : 3_000);

    pc.onnegotiationneeded = async () => {
      try {
        entry.makingOffer = true;
        await pc.setLocalDescription();
        if (pc.localDescription) {
          this.signaling.sendSignal(peerId, {
            kind: 'description',
            description: pc.localDescription.toJSON(),
          });
        }
      } catch (err) {
        console.warn('WebRTC negotiation error:', err);
      } finally {
        entry.makingOffer = false;
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        if (event.candidate.type) {
          entry.candidateTypes.add(event.candidate.type);
        }
        this.signaling.sendSignal(peerId, {
          kind: 'candidate',
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        if (entry.state !== 'failed') {
          entry.state = 'reconnecting';
          this.emitState(entry);
          pc.restartIce();
        }
      } else if (pc.iceConnectionState === 'disconnected') {
        entry.state = 'reconnecting';
        this.handlers.onPeerDisconnected(peerId);
        this.emitState(entry);
      }
    };

    pc.onconnectionstatechange = () => {
      switch (pc.connectionState) {
        case 'connected':
          this.clearConnectTimers(entry);
          entry.diagnostic = undefined;
          if (this.areChannelsOpen(entry)) {
            entry.state = 'connected';
            this.emitState(entry);
          }
          break;
        case 'failed':
          this.clearConnectTimers(entry);
          entry.state = 'failed';
          entry.diagnostic = this.buildDiagnostic(entry);
          this.handlers.onPeerDisconnected(peerId);
          this.emitState(entry);
          break;
        case 'disconnected':
          entry.state = 'reconnecting';
          this.handlers.onPeerDisconnected(peerId);
          this.emitState(entry);
          break;
        case 'closed':
          this.handlers.onPeerDisconnected(peerId);
          break;
        default:
          break;
      }
    };

    // Deterministic pre-negotiated DataChannels: 1 control stream + 4 parallel file streams.
    const control = pc.createDataChannel('control', {
      ordered: true,
      negotiated: true,
      id: 0,
    });
    this.attachControlChannel(entry, control);

    for (let i = 0; i < FILE_CHANNEL_COUNT; i++) {
      const fileCh = pc.createDataChannel(`file-${i}`, {
        ordered: true,
        negotiated: true,
        id: i + 1,
      });
      this.attachFileChannel(entry, i, fileCh);
    }

    return entry;
  }

  private attachControlChannel(entry: ManagedPeer, channel: RTCDataChannel): void {
    channel.binaryType = 'arraybuffer';
    entry.controlChannel = channel;
    channel.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const msg = entry.controlAssembler.push(event.data);
        if (msg) {
          this.handlers.onControlMessage(entry.transport, msg);
        }
      } catch {
        // ignore invalid control frame
      }
    };
    this.bindChannelLifecycle(entry, channel);
  }

  private attachFileChannel(entry: ManagedPeer, index: number, channel: RTCDataChannel): void {
    channel.binaryType = 'arraybuffer';
    entry.fileChannels[index] = channel;
    channel.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.handlers.onBinaryChunk(entry.peerId, event.data);
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          this.handlers.onBinaryChunk(entry.peerId, buf);
        });
      }
    };
    this.bindChannelLifecycle(entry, channel);
  }

  private bindChannelLifecycle(entry: ManagedPeer, channel: RTCDataChannel): void {
    channel.onopen = () => {
      if (this.areChannelsOpen(entry)) {
        this.clearConnectTimers(entry);
        entry.state = 'connected';
        entry.diagnostic = undefined;
        this.emitState(entry);
        this.handlers.onPeerConnected(entry.transport);
      }
    };

    channel.onclose = () => {
      if (entry.state === 'connected') {
        entry.state = 'reconnecting';
        this.handlers.onPeerDisconnected(entry.peerId);
        this.emitState(entry);
      }
    };
  }

  private clearConnectTimers(entry: ManagedPeer): void {
    if (entry.connectTimeoutTimer !== null) {
      clearTimeout(entry.connectTimeoutTimer);
      entry.connectTimeoutTimer = null;
    }
    if (entry.iceRestartTimer !== null) {
      clearTimeout(entry.iceRestartTimer);
      entry.iceRestartTimer = null;
    }
  }

  private areChannelsOpen(entry: ManagedPeer): boolean {
    if (entry.controlChannel?.readyState !== 'open') return false;
    return entry.fileChannels.every((ch) => ch !== null && ch.readyState === 'open');
  }

  private buildDiagnostic(entry: ManagedPeer): string {
    if (entry.candidateTypes.size === 0 && this.iceServers.length === 0) {
      return t(
        '未收集到局域网直连候选地址。请检查浏览器是否拦截了本地 mDNS/WebRTC，或尝试在同一局域网重试。',
        'No local ICE candidates gathered. Check if mDNS/WebRTC is blocked by the browser and ensure both devices share the same LAN.',
      );
    }
    if (this.iceServers.length === 0) {
      return t(
        'P2P 直连超时（纯局域网模式不经服务器中转）。可能原因：路由器开启了 AP 隔离、设备处于不同子网，或系统防火墙拦截了 UDP 端口。',
        'P2P direct connection timed out (no server relay). Check AP isolation, different subnets, or UDP firewall rules.',
      );
    }
    return t(
      'P2P 直连失败，请检查双方防火墙或子网互通情况。',
      'P2P direct connection failed. Please check firewall or local network connectivity.',
    );
  }

  private emitState(entry: ManagedPeer): void {
    this.handlers.onStateChange({
      peerId: entry.peerId,
      state: entry.state,
      diagnostic: entry.diagnostic,
      candidateTypes: Array.from(entry.candidateTypes),
    });
  }
}
