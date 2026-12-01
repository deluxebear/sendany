/**
 * P2P DataChannel & LAN HTTPS stream control & binary framing protocol.
 */

import { isEn } from '../ui/i18n';

export type TransportMode = 'lan-stream' | 'webrtc';
export type RelayReceiveMode = 'fetch' | 'native';

export interface OfferFileMeta {
  index: number;
  name: string;
  relativePath: string;
  size: number;
  mime: string;
  fingerprint: string;
}

export type ControlMessage =
  | {
      type: 'text';
      id: string;
      text: string;
      sentAt: number;
    }
  | {
      type: 'offer';
      transferId: string;
      transferTag: number;
      isFolder: boolean;
      rootName?: string;
      totalBytes: number;
      files: OfferFileMeta[];
      transportMode?: TransportMode;
    }
  | {
      type: 'accept';
      transferId: string;
      startFileIndex: number;
      startOffset: number;
      transportMode?: TransportMode;
      streamNonce?: string;
      relayMode?: RelayReceiveMode;
    }
  | {
      type: 'reject';
      transferId: string;
      reason?: string;
    }
  | {
      type: 'ack';
      transferId: string;
      fileIndex: number;
      ackOffset: number;
      receivedBytes?: number;
    }
  | {
      type: 'pause';
      transferId: string;
    }
  | {
      type: 'resume';
      transferId: string;
      fileIndex: number;
      offset: number;
      streamNonce?: string;
    }
  | {
      type: 'cancel';
      transferId: string;
      reason?: string;
    }
  | {
      type: 'file_done';
      transferId: string;
      fileIndex: number;
      sha256: string;
    }
  | {
      type: 'file_verified';
      transferId: string;
      fileIndex: number;
      ok: boolean;
      actualSha256?: string;
    }
  | {
      type: 'resume_query';
      transferId: string;
    }
  | {
      type: 'resume_state';
      transferId: string;
      canResume: boolean;
      fileIndex: number;
      offset: number;
      streamNonce?: string;
    };

export const CHUNK_HEADER_BYTES = 16;

export function encodeFileChunkFrame(
  transferTag: number,
  fileIndex: number,
  offset: number,
  payload: Uint8Array,
): ArrayBuffer {
  const frame = new Uint8Array(CHUNK_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, transferTag >>> 0, true);
  view.setUint32(4, fileIndex >>> 0, true);
  view.setBigUint64(8, BigInt(offset), true);
  frame.set(payload, CHUNK_HEADER_BYTES);
  return frame.buffer;
}

export interface DecodedChunkFrame {
  transferTag: number;
  fileIndex: number;
  offset: number;
  payload: Uint8Array;
}

export function decodeFileChunkFrame(buffer: ArrayBuffer): DecodedChunkFrame {
  if (buffer.byteLength < CHUNK_HEADER_BYTES) {
    throw new Error(`Invalid chunk frame length: ${buffer.byteLength}`);
  }
  const view = new DataView(buffer);
  const transferTag = view.getUint32(0, true);
  const fileIndex = view.getUint32(4, true);
  const offset = Number(view.getBigUint64(8, true));
  const payload = new Uint8Array(buffer, CHUNK_HEADER_BYTES);
  return { transferTag, fileIndex, offset, payload };
}

export function makeTransferTag(transferId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < transferId.length; i++) {
    hash ^= transferId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export type TransferStatus =
  | 'waiting_accept'
  | 'transferring'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'error';

export interface TransferProgressSnapshot {
  transferId: string;
  direction: 'send' | 'receive';
  peerId: string;
  transportMode?: TransportMode;
  canPause?: boolean;
  isFolder: boolean;
  title: string;
  files: OfferFileMeta[];
  currentFileIndex: number;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  status: TransferStatus;
  verifiedCount: number;
  errorMessage?: string;
  sinkSummary?: string;
  downloadFile?: File;
  downloadFilename?: string;
  previewUrl?: string;
  completedAt?: number;
  isHistory?: boolean;
  cleanupHandle?: () => Promise<void>;
}

const CONTROL_CHUNK_THRESHOLD = 40_000;
const CONTROL_CHUNK_SIZE = 32_000;

interface ControlChunkEnvelope {
  __ctlChunk: true;
  id: string;
  i: number;
  n: number;
  d: string;
}

export function splitControlPayload(raw: string, idFactory: () => string = () => crypto.randomUUID()): string[] {
  if (raw.length <= CONTROL_CHUNK_THRESHOLD) {
    return [raw];
  }
  const id = idFactory();
  const total = Math.ceil(raw.length / CONTROL_CHUNK_SIZE);
  const frames: string[] = [];
  for (let i = 0; i < total; i++) {
    const part: ControlChunkEnvelope = {
      __ctlChunk: true,
      id,
      i,
      n: total,
      d: raw.slice(i * CONTROL_CHUNK_SIZE, (i + 1) * CONTROL_CHUNK_SIZE),
    };
    frames.push(JSON.stringify(part));
  }
  return frames;
}

export class ControlChunkAssembler {
  private readonly pending = new Map<string, { parts: string[]; received: number }>();

  push(raw: string): ControlMessage | null {
    const parsed = JSON.parse(raw) as Partial<ControlChunkEnvelope> | ControlMessage;
    if (parsed && typeof parsed === 'object' && '__ctlChunk' in parsed && parsed.__ctlChunk === true) {
      const { id, i, n, d } = parsed as ControlChunkEnvelope;
      if (!id || typeof i !== 'number' || typeof n !== 'number' || typeof d !== 'string' || n <= 0) {
        return null;
      }
      let entry = this.pending.get(id);
      if (!entry) {
        entry = { parts: new Array<string>(n), received: 0 };
        this.pending.set(id, entry);
      }
      if (entry.parts[i] === undefined) {
        entry.parts[i] = d;
        entry.received += 1;
      }
      if (entry.received < n) {
        return null;
      }
      this.pending.delete(id);
      return JSON.parse(entry.parts.join('')) as ControlMessage;
    }
    return parsed as ControlMessage;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const decimals = idx === 0 ? 0 : idx === 1 ? 1 : 2;
  return `${val.toFixed(decimals)} ${units[idx]}`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return isEn() ? 'Calculating...' : '计算中';
  }
  const rounded = Math.ceil(seconds);
  if (isEn()) {
    if (rounded < 60) return `${rounded}s`;
    const mins = Math.floor(rounded / 60);
    const secs = rounded % 60;
    if (mins < 60) return `${mins}m ${secs}s`;
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
  }
  if (rounded < 60) return `${rounded} 秒`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) return `${mins} 分 ${secs} 秒`;
  const hrs = Math.floor(mins / 60);
  return `${hrs} 小时 ${mins % 60} 分`;
}

/** Smooth 2-second sliding-window speed meter shared by sender and receiver. */
export class SlidingSpeedMeter {
  private readonly samples: Array<{ t: number; bytes: number }> = [];

  constructor(private readonly windowMs = 2000) {}

  reset(bytes = 0, now = performance.now()): void {
    this.samples.length = 0;
    this.samples.push({ t: now, bytes: Math.max(0, bytes) });
  }

  record(bytes: number, now = performance.now()): number {
    const clamped = Math.max(0, bytes);
    const last = this.samples[this.samples.length - 1];
    if (!last || now > last.t) {
      this.samples.push({ t: now, bytes: clamped });
    } else {
      last.bytes = Math.max(last.bytes, clamped);
    }

    const cutoff = now - this.windowMs;
    while (this.samples.length > 2 && this.samples[1].t <= cutoff) {
      this.samples.shift();
    }

    const oldest = this.samples[0];
    if (!oldest) return 0;
    const dtMs = now - oldest.t;
    if (dtMs < 80) return 0;
    const delta = clamped - oldest.bytes;
    return delta > 0 ? (delta * 1000) / dtMs : 0;
  }
}
