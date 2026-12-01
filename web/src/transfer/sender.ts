import type { OutgoingFileItem } from './folder-reader';
import {
  CHUNK_HEADER_BYTES,
  SlidingSpeedMeter,
  encodeFileChunkFrame,
  makeTransferTag,
  type ControlMessage,
  type RelayReceiveMode,
  type TransferProgressSnapshot,
  type TransportMode,
} from './protocol';
import {
  TRANSFER_BLOCK_SIZE,
  computeBlobBlockDigests,
  finalizeBlockTreeHash,
  sha256Block,
} from './sha256';
import { isImageFile } from '../ui/icons';
import { formatTransferTitle, t } from '../ui/i18n';

export interface PeerTransport {
  peerId: string;
  sendControl(msg: ControlMessage): void;
  getFileChannels(): RTCDataChannel[];
  getBufferedAmount(): number;
  getMaxMessageSize(): number;
}

interface OutgoingTransferJob {
  transferId: string;
  transferTag: number;
  transport: PeerTransport;
  transportMode: TransportMode;
  relayMode: RelayReceiveMode;
  streamNonce: string;
  activeXhr: XMLHttpRequest | null;
  activeRelayToken: string | null;
  relayUploadedOffset: number;
  fileHashCache: Map<number, Promise<string>>;
  isFolder: boolean;
  rootName?: string;
  items: OutgoingFileItem[];
  totalBytes: number;
  status: TransferProgressSnapshot['status'];
  currentFileIndex: number;
  currentOffset: number;
  completedPriorBytes: number;
  ackOffsetByFile: Map<number, number>;
  receivedByFile: Map<number, number>;
  verifiedCount: number;
  displayedBytes: number;
  speedBps: number;
  etaSeconds: number | null;
  errorMessage?: string;
  wakeSignal: (() => void) | null;
  loopRunning: boolean;
  restartLoopNeeded: boolean;
  speedMeter: SlidingSpeedMeter;
  telemetryTimer: number | null;
  previewUrl?: string;
  completedAt?: number;
}

const BLOCK_SIZE = TRANSFER_BLOCK_SIZE; // 2 MiB
const CHUNK_PAYLOAD_CAP = 240 * 1024;
const PER_CHANNEL_HIGH_WATER = 4 * 1024 * 1024;
const PER_CHANNEL_LOW_WATER = 1 * 1024 * 1024;
const MAX_IN_FLIGHT_UNACKED_BYTES = 24 * 1024 * 1024;

export interface NegotiatedModeEvent {
  transferId: string;
  peerId: string;
  title: string;
  from: TransportMode;
  to: TransportMode;
}

export class TransferSender {
  private readonly jobs = new Map<string, OutgoingTransferJob>();
  private readonly listeners = new Set<(snap: TransferProgressSnapshot) => void>();
  private readonly modeChangeListeners = new Set<(info: NegotiatedModeEvent) => void>();

  onUpdate(fn: (snap: TransferProgressSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onModeNegotiated(fn: (info: NegotiatedModeEvent) => void): () => void {
    this.modeChangeListeners.add(fn);
    return () => this.modeChangeListeners.delete(fn);
  }

  getJobsForPeer(peerId: string): TransferProgressSnapshot[] {
    const list: TransferProgressSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (job.transport.peerId === peerId) {
        list.push(this.snapshot(job));
      }
    }
    return list;
  }

  hasActiveJobs(): boolean {
    for (const job of this.jobs.values()) {
      if (
        job.status === 'waiting_accept' ||
        job.status === 'transferring' ||
        job.status === 'paused' ||
        job.status === 'verifying'
      ) {
        return true;
      }
    }
    return false;
  }

  hasActiveJobsForPeer(peerId: string): boolean {
    for (const job of this.jobs.values()) {
      if (
        job.transport.peerId === peerId &&
        (job.status === 'waiting_accept' ||
          job.status === 'transferring' ||
          job.status === 'paused' ||
          job.status === 'verifying')
      ) {
        return true;
      }
    }
    return false;
  }

  startBatch(
    transport: PeerTransport,
    items: OutgoingFileItem[],
    isFolder: boolean,
    rootName?: string,
    transportMode: TransportMode = 'lan-stream',
  ): TransferProgressSnapshot {
    const transferId = crypto.randomUUID();
    const transferTag = makeTransferTag(transferId);
    const totalBytes = items.reduce((acc, item) => acc + item.size, 0);

    const job: OutgoingTransferJob = {
      transferId,
      transferTag,
      transport,
      transportMode,
      relayMode: 'fetch',
      streamNonce: '',
      activeXhr: null,
      activeRelayToken: null,
      relayUploadedOffset: 0,
      fileHashCache: new Map(),
      isFolder,
      rootName,
      items,
      totalBytes,
      status: 'waiting_accept',
      currentFileIndex: 0,
      currentOffset: 0,
      completedPriorBytes: 0,
      ackOffsetByFile: new Map(),
      receivedByFile: new Map(),
      verifiedCount: 0,
      displayedBytes: 0,
      speedBps: 0,
      etaSeconds: null,
      wakeSignal: null,
      loopRunning: false,
      restartLoopNeeded: false,
      speedMeter: new SlidingSpeedMeter(2000),
      telemetryTimer: null,
      previewUrl:
        !isFolder &&
        items.length >= 1 &&
        isImageFile(items[0].name, items[0].mime) &&
        typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(items[0].file)
          : undefined,
    };

    this.jobs.set(transferId, job);

    transport.sendControl({
      type: 'offer',
      transferId,
      transferTag,
      isFolder,
      rootName,
      totalBytes,
      transportMode,
      files: items.map((item, index) => ({
        index,
        name: item.name,
        relativePath: item.relativePath,
        size: item.size,
        mime: item.mime,
        fingerprint: item.fingerprint,
      })),
    });

    const snap = this.snapshot(job);
    this.emit(snap);
    return snap;
  }

  private abortActiveRelay(job: OutgoingTransferJob): void {
    if (job.activeXhr) {
      job.activeXhr.abort();
      job.activeXhr = null;
    }
  }

  pause(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job) return;
    if (job.status === 'transferring' || job.status === 'waiting_accept') {
      job.status = 'paused';
      this.abortActiveRelay(job);
      if (job.transportMode === 'lan-stream') {
        const confirmed = Math.max(
          job.ackOffsetByFile.get(job.currentFileIndex) ?? 0,
          job.receivedByFile.get(job.currentFileIndex) ?? 0,
        );
        job.currentOffset = Math.floor(confirmed / BLOCK_SIZE) * BLOCK_SIZE;
      } else {
        job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
      }
      job.relayUploadedOffset = job.currentOffset;
      job.displayedBytes = Math.min(job.totalBytes, job.completedPriorBytes + job.currentOffset);
      job.speedBps = 0;
      job.etaSeconds = null;
      this.stopTelemetry(job);
      job.transport.sendControl({ type: 'pause', transferId });
      job.wakeSignal?.();
      this.emit(this.snapshot(job));
    }
  }

  resume(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'paused') return;
    if (job.transportMode === 'lan-stream') {
      if (job.relayMode === 'native') return;
      job.status = 'transferring';
      job.speedMeter.reset(job.displayedBytes);
      this.startTelemetry(job);
      job.transport.sendControl({ type: 'resume_query', transferId });
      this.emit(this.snapshot(job));
      return;
    }
    job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
    job.displayedBytes = Math.min(job.totalBytes, job.completedPriorBytes + job.currentOffset);
    job.status = 'transferring';
    job.speedMeter.reset(job.displayedBytes);
    this.startTelemetry(job);
    job.transport.sendControl({
      type: 'resume',
      transferId,
      fileIndex: job.currentFileIndex,
      offset: job.currentOffset,
    });
    this.emit(this.snapshot(job));
    void this.runSendLoop(job);
  }

  cancel(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job) return;
    if (job.status === 'completed' || job.status === 'cancelled') return;
    job.status = 'cancelled';
    this.abortActiveRelay(job);
    if (job.activeRelayToken) {
      void fetch(`/api/relay/${encodeURIComponent(job.activeRelayToken)}`, { method: 'DELETE' }).catch(() => undefined);
      job.activeRelayToken = null;
    }
    job.speedBps = 0;
    job.etaSeconds = null;
    this.stopTelemetry(job);
    job.transport.sendControl({ type: 'cancel', transferId });
    job.wakeSignal?.();
    this.emit(this.snapshot(job));
  }

  handleControl(msg: ControlMessage): void {
    switch (msg.type) {
      case 'accept': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        const proposedMode = job.transportMode;
        const negotiatedMode: TransportMode =
          proposedMode === 'webrtc'
            ? 'webrtc'
            : (msg.transportMode ?? proposedMode ?? 'webrtc');
        job.transportMode = negotiatedMode;
        if (negotiatedMode !== proposedMode) {
          const title = this.snapshot(job).title;
          for (const fn of this.modeChangeListeners) {
            fn({
              transferId: job.transferId,
              peerId: job.transport.peerId,
              title,
              from: proposedMode,
              to: negotiatedMode,
            });
          }
        }
        job.relayMode = msg.relayMode ?? 'fetch';
        job.streamNonce = msg.streamNonce ?? '';
        job.currentFileIndex = Math.max(0, msg.startFileIndex);
        job.currentOffset = Math.max(0, msg.startOffset);
        job.relayUploadedOffset = job.currentOffset;
        job.completedPriorBytes = this.sumSizesBefore(job, job.currentFileIndex);
        job.ackOffsetByFile.set(job.currentFileIndex, job.currentOffset);
        job.receivedByFile.set(job.currentFileIndex, job.currentOffset);
        job.displayedBytes = Math.min(job.totalBytes, job.completedPriorBytes + job.currentOffset);
        job.status = 'transferring';
        job.speedMeter.reset(job.displayedBytes);
        this.startTelemetry(job);
        this.emit(this.snapshot(job));
        this.launchSendLoop(job);
        break;
      }
      case 'reject': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        job.status = 'rejected';
        job.speedBps = 0;
        this.stopTelemetry(job);
        job.wakeSignal?.();
        this.emit(this.snapshot(job));
        break;
      }
      case 'ack': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        let updated = false;
        const prevAck = job.ackOffsetByFile.get(msg.fileIndex) ?? 0;
        if (msg.ackOffset > prevAck) {
          job.ackOffsetByFile.set(msg.fileIndex, msg.ackOffset);
          updated = true;
        }
        const incomingRecv = msg.receivedBytes ?? msg.ackOffset;
        const prevRecv = job.receivedByFile.get(msg.fileIndex) ?? 0;
        if (incomingRecv > prevRecv) {
          job.receivedByFile.set(msg.fileIndex, incomingRecv);
          updated = true;
        }
        if (updated) {
          job.wakeSignal?.();
        }
        break;
      }
      case 'pause': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (job.status === 'transferring') {
          job.status = 'paused';
          this.abortActiveRelay(job);
          if (job.transportMode === 'lan-stream') {
            const confirmed = Math.max(
              job.ackOffsetByFile.get(job.currentFileIndex) ?? 0,
              job.receivedByFile.get(job.currentFileIndex) ?? 0,
            );
            job.currentOffset = Math.floor(confirmed / BLOCK_SIZE) * BLOCK_SIZE;
          } else {
            job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
          }
          job.relayUploadedOffset = job.currentOffset;
          job.displayedBytes = Math.min(job.totalBytes, job.completedPriorBytes + job.currentOffset);
          job.speedBps = 0;
          job.etaSeconds = null;
          this.stopTelemetry(job);
          job.wakeSignal?.();
          this.emit(this.snapshot(job));
        }
        break;
      }
      case 'resume': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (job.status === 'paused' || job.status === 'error') {
          if (msg.streamNonce) {
            job.streamNonce = msg.streamNonce;
          }
          job.currentFileIndex = Math.max(0, msg.fileIndex);
          job.currentOffset = Math.floor(Math.max(0, msg.offset) / BLOCK_SIZE) * BLOCK_SIZE;
          job.relayUploadedOffset = job.currentOffset;
          job.completedPriorBytes = this.sumSizesBefore(job, job.currentFileIndex);
          job.ackOffsetByFile.set(job.currentFileIndex, job.currentOffset);
          job.receivedByFile.set(job.currentFileIndex, job.currentOffset);
          job.displayedBytes = Math.min(job.totalBytes, job.completedPriorBytes + job.currentOffset);
          job.status = 'transferring';
          job.errorMessage = undefined;
          job.speedMeter.reset(job.displayedBytes);
          this.startTelemetry(job);
          this.emit(this.snapshot(job));
          this.launchSendLoop(job);
        }
        break;
      }
      case 'cancel': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        job.status = 'cancelled';
        this.abortActiveRelay(job);
        job.activeRelayToken = null;
        job.speedBps = 0;
        job.etaSeconds = null;
        this.stopTelemetry(job);
        job.wakeSignal?.();
        this.emit(this.snapshot(job));
        break;
      }
      case 'file_verified': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (!msg.ok) {
          job.status = 'error';
          job.speedBps = 0;
          job.errorMessage = t(`文件校验不一致（#${msg.fileIndex + 1}）`, `File checksum mismatch (#${msg.fileIndex + 1})`);
          this.stopTelemetry(job);
          job.wakeSignal?.();
          this.emit(this.snapshot(job));
          return;
        }
        job.verifiedCount = Math.max(job.verifiedCount, msg.fileIndex + 1);
        job.wakeSignal?.();
        if (job.verifiedCount >= job.items.length) {
          job.status = 'completed';
          job.completedAt = Date.now();
          job.displayedBytes = job.totalBytes;
          job.speedBps = 0;
          job.etaSeconds = 0;
          this.stopTelemetry(job);
        }
        this.emit(this.snapshot(job));
        break;
      }
      case 'resume_state': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (msg.canResume && (job.status === 'paused' || job.status === 'transferring' || job.status === 'error')) {
          if (msg.streamNonce) {
            job.streamNonce = msg.streamNonce;
          }
          job.currentFileIndex = Math.max(0, msg.fileIndex);
          job.currentOffset = Math.floor(Math.max(0, msg.offset) / BLOCK_SIZE) * BLOCK_SIZE;
          job.relayUploadedOffset = job.currentOffset;
          job.completedPriorBytes = this.sumSizesBefore(job, job.currentFileIndex);
          job.ackOffsetByFile.set(job.currentFileIndex, job.currentOffset);
          job.receivedByFile.set(job.currentFileIndex, job.currentOffset);
          job.displayedBytes = Math.min(job.totalBytes, job.completedPriorBytes + job.currentOffset);
          job.status = 'transferring';
          job.errorMessage = undefined;
          job.speedMeter.reset(job.displayedBytes);
          this.startTelemetry(job);
          this.emit(this.snapshot(job));
          this.launchSendLoop(job);
        }
        break;
      }
      default:
        break;
    }
  }

  onPeerReconnected(peerId: string): void {
    for (const job of this.jobs.values()) {
      if (
        job.transport.peerId === peerId &&
        (job.status === 'transferring' || job.status === 'paused' || job.status === 'error')
      ) {
        job.transport.sendControl({ type: 'resume_query', transferId: job.transferId });
      }
    }
  }

  onPeerDisconnected(peerId: string): void {
    for (const job of this.jobs.values()) {
      if (job.transport.peerId === peerId && job.status === 'transferring') {
        job.status = 'paused';
        this.abortActiveRelay(job);
        if (job.transportMode === 'lan-stream') {
          const confirmed = Math.max(
            job.ackOffsetByFile.get(job.currentFileIndex) ?? 0,
            job.receivedByFile.get(job.currentFileIndex) ?? 0,
          );
          job.currentOffset = Math.floor(confirmed / BLOCK_SIZE) * BLOCK_SIZE;
        } else {
          job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
        }
        job.relayUploadedOffset = job.currentOffset;
        job.speedBps = 0;
        job.etaSeconds = null;
        this.stopTelemetry(job);
        job.wakeSignal?.();
        this.emit(this.snapshot(job));
      }
    }
  }

  private startTelemetry(job: OutgoingTransferJob): void {
    this.stopTelemetry(job);
    job.telemetryTimer = window.setInterval(() => {
      this.tickTelemetry(job);
    }, 250);
  }

  private stopTelemetry(job: OutgoingTransferJob): void {
    if (job.telemetryTimer !== null) {
      clearInterval(job.telemetryTimer);
      job.telemetryTimer = null;
    }
  }

  private tickTelemetry(job: OutgoingTransferJob): void {
    if (job.status !== 'transferring' && job.status !== 'verifying') return;

    let confirmedTotal = 0;
    for (let i = 0; i < job.items.length; i++) {
      const sz = job.items[i].size;
      if (i < job.verifiedCount) {
        confirmedTotal += sz;
      } else {
        const acked = Math.max(
          job.ackOffsetByFile.get(i) ?? 0,
          job.receivedByFile.get(i) ?? 0,
        );
        confirmedTotal += Math.min(sz, acked);
      }
    }

    if (job.transportMode === 'lan-stream') {
      const optimisticCap =
        confirmedTotal > 0
          ? confirmedTotal
          : Math.min(job.totalBytes, job.completedPriorBytes + Math.min(job.relayUploadedOffset, 2 * 1024 * 1024));
      job.displayedBytes = Math.min(
        job.totalBytes,
        Math.max(job.displayedBytes, confirmedTotal, optimisticCap),
      );
    } else {
      const queuedTotal = this.totalTransferredBytes(job);
      const buffered = job.transport.getBufferedAmount();
      const wireDrained = Math.max(0, queuedTotal - buffered);
      job.displayedBytes = Math.min(
        job.totalBytes,
        Math.max(job.displayedBytes, wireDrained, confirmedTotal),
      );
    }

    const now = performance.now();
    job.speedBps = job.speedMeter.record(job.displayedBytes, now);
    const remaining = Math.max(0, job.totalBytes - job.displayedBytes);
    job.etaSeconds = job.speedBps > 0 ? remaining / job.speedBps : null;
    this.emit(this.snapshot(job));
  }

  private sumSizesBefore(job: OutgoingTransferJob, fileIndex: number): number {
    let total = 0;
    for (let i = 0; i < fileIndex && i < job.items.length; i++) {
      total += job.items[i].size;
    }
    return total;
  }

  private totalTransferredBytes(job: OutgoingTransferJob): number {
    return job.completedPriorBytes + job.currentOffset;
  }

  private pickBestChannel(channels: RTCDataChannel[]): RTCDataChannel | null {
    let best: RTCDataChannel | null = null;
    for (const ch of channels) {
      if (ch.readyState !== 'open') continue;
      if (!best || ch.bufferedAmount < best.bufferedAmount) {
        best = ch;
      }
    }
    return best;
  }

  private launchSendLoop(job: OutgoingTransferJob): void {
    if (job.transportMode === 'lan-stream' && job.streamNonce) {
      void this.runRelaySendLoop(job);
    } else {
      void this.runSendLoop(job);
    }
  }

  private getOrComputeFileHash(job: OutgoingTransferJob, fileIndex: number, file: File): Promise<string> {
    const existing = job.fileHashCache.get(fileIndex);
    if (existing) return existing;
    const p = computeBlobBlockDigests(file, file.size, BLOCK_SIZE).then(finalizeBlockTreeHash);
    job.fileHashCache.set(fileIndex, p);
    return p;
  }

  private uploadViaXhr(
    job: OutgoingTransferJob,
    token: string,
    file: File,
    startOffset: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      job.activeXhr = xhr;
      xhr.open('PUT', `/api/relay/${encodeURIComponent(token)}`, true);

      xhr.upload.onprogress = (ev) => {
        if (job.status === 'transferring') {
          job.relayUploadedOffset = Math.min(file.size, startOffset + ev.loaded);
        }
      };

      xhr.onload = () => {
        if (job.activeXhr === xhr) job.activeXhr = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          job.relayUploadedOffset = file.size;
          resolve();
        } else if (job.status === 'paused' || job.status === 'cancelled') {
          resolve();
        } else {
          reject(new Error(t(`高速中转上传失败 (HTTP ${xhr.status})`, `LAN Relay upload failed (HTTP ${xhr.status})`)));
        }
      };

      xhr.onerror = () => {
        if (job.activeXhr === xhr) job.activeXhr = null;
        if (job.status === 'paused' || job.status === 'cancelled') {
          resolve();
        } else {
          reject(new Error(t('高速中转网络连接中断', 'LAN Relay network connection lost')));
        }
      };

      xhr.onabort = () => {
        if (job.activeXhr === xhr) job.activeXhr = null;
        resolve();
      };

      const body = startOffset > 0 ? file.slice(startOffset) : file;
      xhr.send(body);
    });
  }

  private waitForWakeSignal(job: OutgoingTransferJob, timeoutMs = 100): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (job.wakeSignal === done) job.wakeSignal = null;
        resolve();
      };
      job.wakeSignal = done;
      const timer = setTimeout(done, timeoutMs);
    });
  }

  private async runRelaySendLoop(job: OutgoingTransferJob): Promise<void> {
    if (job.loopRunning) {
      job.restartLoopNeeded = true;
      return;
    }
    job.loopRunning = true;

    try {
      do {
        job.restartLoopNeeded = false;
        while (job.status === 'transferring' && job.currentFileIndex < job.items.length) {
          while (job.status === 'transferring' && job.currentFileIndex - job.verifiedCount >= 4) {
            await this.waitForWakeSignal(job, 120);
          }
          if (job.status !== 'transferring') break;

          const item = job.items[job.currentFileIndex];
          const startOffset = Math.max(0, job.currentOffset);
          const token = `${job.streamNonce}_${job.currentFileIndex}_${startOffset}`;
          job.activeRelayToken = token;
          job.relayUploadedOffset = startOffset;

          const hashPromise =
            job.relayMode === 'fetch'
              ? this.getOrComputeFileHash(job, job.currentFileIndex, item.file)
              : null;

          await this.uploadViaXhr(job, token, item.file, startOffset);
          if (job.status !== 'transferring') break;

          const sha256 = hashPromise ? await hashPromise : 'stream-tls-verified';
          if (job.status !== 'transferring') break;

          job.transport.sendControl({
            type: 'file_done',
            transferId: job.transferId,
            fileIndex: job.currentFileIndex,
            sha256,
          });

          job.completedPriorBytes += item.size;
          job.currentFileIndex += 1;
          job.currentOffset = 0;
          job.relayUploadedOffset = 0;
          job.activeRelayToken = null;

          if (job.currentFileIndex >= job.items.length) {
            job.status = 'verifying';
          }
          this.tickTelemetry(job);
        }
      } while (job.restartLoopNeeded && job.status === 'transferring');
    } catch (err) {
      job.status = 'error';
      job.speedBps = 0;
      this.stopTelemetry(job);
      job.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit(this.snapshot(job));
    } finally {
      job.loopRunning = false;
    }
  }

  private async runSendLoop(job: OutgoingTransferJob): Promise<void> {
    if (job.loopRunning) {
      job.restartLoopNeeded = true;
      return;
    }
    job.loopRunning = true;

    try {
      do {
        job.restartLoopNeeded = false;
        while (job.status === 'transferring' && job.currentFileIndex < job.items.length) {
          // Bound sender pipeline to at most 4 unverified files ahead of the receiver
          while (job.status === 'transferring' && job.currentFileIndex - job.verifiedCount >= 4) {
            const liveChannels = job.transport.getFileChannels();
            if (liveChannels.length === 0) {
              job.status = 'paused';
              job.speedBps = 0;
              this.stopTelemetry(job);
              this.emit(this.snapshot(job));
              return;
            }
            await this.waitForAnyChannelDrain(job, liveChannels);
          }
          if (job.status !== 'transferring') break;

          const item = job.items[job.currentFileIndex];
          const channels = job.transport.getFileChannels();
          if (channels.length === 0) {
            job.status = 'paused';
            job.speedBps = 0;
            this.stopTelemetry(job);
            this.emit(this.snapshot(job));
            return;
          }

          const chunkSize = Math.max(
            16384,
            Math.min(CHUNK_PAYLOAD_CAP, job.transport.getMaxMessageSize() - CHUNK_HEADER_BYTES - 512),
          );

          const alignedStart = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
          job.currentOffset = alignedStart;

          const hashPromises: Promise<Uint8Array>[] = [];
          if (alignedStart > 0) {
            const prefixDigests = await computeBlobBlockDigests(item.file, alignedStart, BLOCK_SIZE);
            for (const d of prefixDigests) {
              hashPromises.push(Promise.resolve(d));
            }
          }

          let blockStart = alignedStart;
          let nextBlockPromise: Promise<ArrayBuffer> | null =
            blockStart < item.size
              ? item.file.slice(blockStart, Math.min(blockStart + BLOCK_SIZE, item.size)).arrayBuffer()
              : null;

          while (job.status === 'transferring' && blockStart < item.size && nextBlockPromise) {
            const blockEnd = Math.min(blockStart + BLOCK_SIZE, item.size);
            const blockBuf = await nextBlockPromise;
            if (job.status !== 'transferring') break;

            const nextStart = blockEnd;
            nextBlockPromise =
              nextStart < item.size
                ? item.file.slice(nextStart, Math.min(nextStart + BLOCK_SIZE, item.size)).arrayBuffer()
                : null;

            const blockBytes = new Uint8Array(blockBuf);
            hashPromises.push(sha256Block(blockBytes));

            // Dynamic chunk-level striping across all open file channels across both RTCPeerConnections
            let pos = blockStart;
            while (job.status === 'transferring' && pos < blockEnd) {
              const liveChannels = job.transport.getFileChannels();
              if (liveChannels.length === 0) {
                job.status = 'paused';
                job.currentOffset = blockStart;
                job.speedBps = 0;
                this.stopTelemetry(job);
                this.emit(this.snapshot(job));
                return;
              }

              const confirmed = Math.max(
                job.ackOffsetByFile.get(job.currentFileIndex) ?? 0,
                job.receivedByFile.get(job.currentFileIndex) ?? 0,
              );
              const candidate = this.pickBestChannel(liveChannels);
              if (
                !candidate ||
                candidate.bufferedAmount > PER_CHANNEL_HIGH_WATER ||
                pos - confirmed >= MAX_IN_FLIGHT_UNACKED_BYTES
              ) {
                await this.waitForAnyChannelDrain(job, liveChannels);
                continue;
              }

              const end = Math.min(pos + chunkSize, blockEnd);
              const relStart = pos - blockStart;
              const relEnd = end - blockStart;
              const frame = encodeFileChunkFrame(
                job.transferTag,
                job.currentFileIndex,
                pos,
                blockBytes.subarray(relStart, relEnd),
              );
              candidate.send(frame);
              pos = end;
              job.currentOffset = pos;
            }

            if (job.status !== 'transferring') {
              job.currentOffset = blockStart;
              break;
            }

            blockStart = blockEnd;
          }

          if (job.status !== 'transferring') {
            this.emit(this.snapshot(job));
            return;
          }

          const digests = await Promise.all(hashPromises);
          const sha256 = await finalizeBlockTreeHash(digests);
          job.transport.sendControl({
            type: 'file_done',
            transferId: job.transferId,
            fileIndex: job.currentFileIndex,
            sha256,
          });

          job.completedPriorBytes += item.size;
          job.currentFileIndex += 1;
          job.currentOffset = 0;

          if (job.currentFileIndex >= job.items.length) {
            job.status = 'verifying';
          }
          this.tickTelemetry(job);
        }
      } while (job.restartLoopNeeded && job.status === 'transferring');
    } catch (err) {
      job.status = 'error';
      job.speedBps = 0;
      this.stopTelemetry(job);
      job.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit(this.snapshot(job));
    } finally {
      job.loopRunning = false;
    }
  }

  private waitForAnyChannelDrain(job: OutgoingTransferJob, channels: RTCDataChannel[]): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        for (const ch of channels) {
          ch.removeEventListener('bufferedamountlow', done);
          ch.removeEventListener('close', done);
        }
        clearTimeout(timer);
        if (job.wakeSignal === done) {
          job.wakeSignal = null;
        }
        resolve();
      };
      job.wakeSignal = done;
      for (const ch of channels) {
        ch.bufferedAmountLowThreshold = PER_CHANNEL_LOW_WATER;
        ch.addEventListener('bufferedamountlow', done, { once: true });
        ch.addEventListener('close', done, { once: true });
      }
      const timer = setTimeout(done, 16);
    });
  }

  private snapshot(job: OutgoingTransferJob): TransferProgressSnapshot {
    const title = formatTransferTitle(job.isFolder, job.rootName, job.items);

    return {
      transferId: job.transferId,
      direction: 'send',
      peerId: job.transport.peerId,
      transportMode: job.transportMode,
      canPause: !(job.transportMode === 'lan-stream' && job.relayMode === 'native'),
      isFolder: job.isFolder,
      title,
      files: job.items.map((item, index) => ({
        index,
        name: item.name,
        relativePath: item.relativePath,
        size: item.size,
        mime: item.mime,
        fingerprint: item.fingerprint,
      })),
      currentFileIndex: job.currentFileIndex,
      bytesTransferred: job.status === 'completed' ? job.totalBytes : Math.min(job.totalBytes, job.displayedBytes),
      totalBytes: job.totalBytes,
      speedBps: job.speedBps,
      etaSeconds: job.etaSeconds,
      status: job.status,
      verifiedCount: job.verifiedCount,
      errorMessage: job.errorMessage,
      previewUrl: job.previewUrl,
      completedAt: job.completedAt,
    };
  }

  private emit(snap: TransferProgressSnapshot): void {
    for (const fn of this.listeners) fn(snap);
  }
}
