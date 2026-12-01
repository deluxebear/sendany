import { isEn } from '../ui/i18n';

export type DeviceType = 'phone' | 'tablet' | 'laptop' | 'desktop';

export const DEVICE_TYPE_LABELS: Record<DeviceType, string> = {
  phone: '手机',
  tablet: '平板',
  laptop: '笔记本',
  desktop: '台式机',
};

const DEVICE_TYPE_LABELS_EN: Record<DeviceType, string> = {
  phone: 'Phone',
  tablet: 'Tablet',
  laptop: 'Laptop',
  desktop: 'Desktop',
};

export function getDeviceTypeLabel(type: DeviceType): string {
  return isEn() ? DEVICE_TYPE_LABELS_EN[type] || 'Device' : DEVICE_TYPE_LABELS[type] || '设备';
}

export interface PeerInfo {
  id: string;
  name: string;
  deviceType: DeviceType;
  room: string;
  clientId?: string;
}

export interface ServerConfig {
  version?: string;
  requiresAuth: boolean;
  authenticated: boolean;
  iceServers: RTCIceServer[];
  httpsUrl: string;
  httpUrl: string | null;
  tlsEnabled: boolean;
  hasLocalCa: boolean;
}

export type SignalEnvelope =
  | { kind: 'description'; description: RTCSessionDescriptionInit }
  | { kind: 'candidate'; candidate: RTCIceCandidateInit };

export type SignalingStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'unauthorized'
  | 'replaced';

export type SignalingEvent =
  | { type: 'status'; status: SignalingStatus }
  | { type: 'welcome'; self: PeerInfo; room: string; peers: PeerInfo[] }
  | { type: 'peer_joined'; peer: PeerInfo }
  | { type: 'peer_left'; peerId: string }
  | { type: 'peer_updated'; peer: PeerInfo }
  | { type: 'signal'; from: string; payload: SignalEnvelope }
  | { type: 'error'; message: string };

export function detectDeviceType(): DeviceType {
  const ua = navigator.userAgent.toLowerCase();
  const isTouch = navigator.maxTouchPoints > 0;
  if (/iphone|ipod|android.*mobile|windows phone/.test(ua)) return 'phone';
  if (/ipad|tablet|playbook|silk/.test(ua) || (/android/.test(ua) && !/mobile/.test(ua))) {
    return 'tablet';
  }
  if (/macintosh/.test(ua) && isTouch) return 'tablet';
  if (/windows|macintosh|linux/.test(ua)) {
    return window.innerWidth <= 1440 ? 'laptop' : 'desktop';
  }
  return 'laptop';
}

export function generateDefaultDeviceName(deviceType: DeviceType): string {
  if (isEn()) {
    const adjectives = ['Swift', 'Solar', 'Sky', 'Nova', 'Orbit', 'Amber', 'Breeze', 'Cloud'];
    const nouns: Record<DeviceType, string[]> = {
      phone: ['Phone', 'Pocket', 'Mobile'],
      tablet: ['Tablet', 'Pad'],
      laptop: ['Laptop', 'Book'],
      desktop: ['Desktop', 'Station'],
    };
    const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
    const list = nouns[deviceType];
    const noun = list[Math.floor(Math.random() * list.length)];
    const num = Math.floor(10 + Math.random() * 90);
    return `${adj}${noun}-${num}`;
  }
  const adjectives = ['轻快', '暖阳', '晴空', '灵动', '星语', '小橘', '海风', '云朵'];
  const nouns: Record<DeviceType, string[]> = {
    phone: ['手机', '口袋机', '随身端'],
    tablet: ['平板', '画板'],
    laptop: ['笔记本', '工作本'],
    desktop: ['台式机', '主机'],
  };
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const list = nouns[deviceType];
  const noun = list[Math.floor(Math.random() * list.length)];
  const num = Math.floor(10 + Math.random() * 90);
  return `${adj}${noun}-${num}`;
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private backoffMs = 800;
  private closedByUser = false;
  private readonly listeners = new Set<(ev: SignalingEvent) => void>();

  constructor(
    private deviceName: string,
    private readonly deviceType: DeviceType,
    private room: string = 'lobby',
    private readonly clientId: string = '',
  ) {}

  onEvent(fn: (ev: SignalingEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  disconnect(): void {
    this.closedByUser = true;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
    this.emit({ type: 'status', status: 'disconnected' });
  }

  rename(name: string): void {
    this.deviceName = name;
    this.sendRaw({ type: 'rename', name });
  }

  joinRoom(room: string): void {
    this.room = room || 'lobby';
    this.sendRaw({ type: 'join_room', room: this.room });
  }

  sendSignal(to: string, payload: SignalEnvelope): void {
    this.sendRaw({ type: 'signal', to, payload });
  }

  private openSocket(): void {
    if (this.closedByUser) return;
    this.clearTimers();
    this.emit({ type: 'status', status: this.backoffMs > 800 ? 'reconnecting' : 'connecting' });

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      this.backoffMs = 800;
      this.emit({ type: 'status', status: 'connected' });
      this.sendRaw({
        type: 'hello',
        name: this.deviceName,
        deviceType: this.deviceType,
        room: this.room,
        clientId: this.clientId || undefined,
      });
      this.heartbeatTimer = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 15_000);
    };

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const msg = JSON.parse(event.data) as Record<string, unknown>;
        switch (msg.type) {
          case 'welcome':
            this.room = String(msg.room ?? 'lobby');
            this.emit({
              type: 'welcome',
              self: msg.self as PeerInfo,
              room: this.room,
              peers: (msg.peers as PeerInfo[]) ?? [],
            });
            break;
          case 'peer_joined':
            this.emit({ type: 'peer_joined', peer: msg.peer as PeerInfo });
            break;
          case 'peer_left':
            this.emit({ type: 'peer_left', peerId: String(msg.peerId) });
            break;
          case 'peer_updated':
            this.emit({ type: 'peer_updated', peer: msg.peer as PeerInfo });
            break;
          case 'signal':
            this.emit({
              type: 'signal',
              from: String(msg.from),
              payload: msg.payload as SignalEnvelope,
            });
            break;
          case 'error':
            this.emit({ type: 'error', message: String(msg.message ?? '信令服务异常') });
            break;
          default:
            break;
        }
      } catch {
        // Ignore malformed server payload
      }
    };

    ws.onclose = (event) => {
      this.clearTimers();
      this.ws = null;
      if (this.closedByUser) return;
      if (event.code === 4401) {
        this.emit({ type: 'status', status: 'unauthorized' });
        return;
      }
      if (event.code === 4409) {
        this.closedByUser = true;
        this.emit({ type: 'status', status: 'replaced' });
        return;
      }
      this.emit({ type: 'status', status: 'reconnecting' });
      const jitter = Math.floor(Math.random() * 400);
      const delay = this.backoffMs + jitter;
      this.backoffMs = Math.min(this.backoffMs * 1.6, 10_000);
      this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };
  }

  private sendRaw(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private emit(ev: SignalingEvent): void {
    for (const fn of this.listeners) fn(ev);
  }
}
