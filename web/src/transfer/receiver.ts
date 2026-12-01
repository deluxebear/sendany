import {
  SlidingSpeedMeter,
  decodeFileChunkFrame,
  type ControlMessage,
  type DecodedChunkFrame,
  type OfferFileMeta,
  type RelayReceiveMode,
  type TransferProgressSnapshot,
  type TransportMode,
} from './protocol';
import {
  TRANSFER_BLOCK_SIZE,
  finalizeBlockTreeHash,
  sha256Block,
} from './sha256';
import { isImageFile } from '../ui/icons';
import { formatTransferTitle, t } from '../ui/i18n';
import type { PeerTransport } from './sender';

type DiskSinkKind = 'fsa-file' | 'fsa-dir' | 'opfs-file' | 'opfs-zip' | 'blob' | 'relay-native';

function isAppleSafariBrowser(): boolean {
  const ua = navigator.userAgent;
  return /safari/i.test(ua) && !/chrome|crios|chromium|edg|edgios|firefox|fxios/i.test(ua);
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iphone|ipad|ipod/i.test(ua)) return true;
  return /macintosh/i.test(ua) && (navigator.maxTouchPoints ?? 0) > 1;
}

export function isIosStandalonePwa(): boolean {
  if (!isIosDevice()) return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(display-mode: standalone)').matches;
  }
  return false;
}

interface FileSystemWritableLike {
  write(data: { type: 'write'; position: number; data: Uint8Array } | Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable(opts?: { keepExistingData?: boolean }): Promise<FileSystemWritableLike>;
  getFile(): Promise<File>;
}

interface FileSystemDirectoryHandleLike {
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FileSystemDirectoryHandleLike>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileSystemFileHandleLike>;
}

interface InProgressBlock {
  blockStart: number;
  expectedLen: number;
  receivedLen: number;
  seenOffsets: Set<number>;
  data: Uint8Array<ArrayBuffer>;
}

interface IncomingTransferJob {
  transferId: string;
  transferTag: number;
  transport: PeerTransport;
  transportMode: TransportMode;
  relayMode: RelayReceiveMode;
  streamNonce: string;
  relayAbort: AbortController | null;
  nativePollTimer: number | null;
  activeRelayToken: string | null;
  relayStreamEofFiles: Set<number>;
  isFolder: boolean;
  rootName?: string;
  files: OfferFileMeta[];
  totalBytes: number;
  status: TransferProgressSnapshot['status'];
  sinkKind: DiskSinkKind;
  fsaSingleFileHandle?: FileSystemFileHandleLike;
  fsaDirHandle?: FileSystemDirectoryHandleLike;
  activeWritable?: FileSystemWritableLike;
  activeBlobChunks?: Uint8Array<ArrayBuffer>[];
  completedBlobs?: { file: OfferFileMeta; blob: Blob }[];
  opfsKeyPrefix: string;
  opfsCompletedFiles: { name: string; key: string; file?: File }[];
  opfsZipKey?: string;
  currentFileIndex: number;
  inProgressBlocks: Map<number, InProgressBlock>;
  flushedBlocks: Set<number>;
  completedSeqBlocks: Map<number, Uint8Array<ArrayBuffer>>;
  blockDigests: Map<number, Uint8Array>;
  nextContiguousBlock: number;
  contiguousFlushedBytes: number;
  lastAckedOffset: number;
  lastAckedTotalBytes: number;
  lastAckSentAt: number;
  bytesReceivedForCurrentFile: number;
  completedPriorBytes: number;
  verifiedCount: number;
  speedBps: number;
  etaSeconds: number | null;
  speedMeter: SlidingSpeedMeter;
  telemetryTimer: number | null;
  fsaWriteBatch: Array<{ blockIndex: number; blockStart: number; data: Uint8Array<ArrayBuffer> }>;
  pendingChain: Promise<void>;
  pendingFileDoneByIndex: Map<number, string>;
  pendingFutureFileChunks: Map<number, ArrayBuffer[]>;
  errorMessage?: string;
  sinkSummary?: string;
  downloadFile?: File;
  downloadFilename?: string;
  previewUrl?: string;
  completedAt?: number;
  autoCleanupTimer?: number | null;
}

const BLOCK_SIZE = TRANSFER_BLOCK_SIZE; // 2 MiB
const ACK_INTERVAL_BYTES = 1 * 1024 * 1024; // 1 MiB
const ACK_INTERVAL_MS = 250;
const FSA_COALESCE_BLOCKS = 4; // Coalesce up to 8 MiB per FileSystemWritable IPC call

class DiskWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('./disk-worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (
        event: MessageEvent<{ id: number; ok: boolean; result?: unknown; error?: string }>,
      ) => {
        const entry = this.pending.get(event.data.id);
        if (!entry) return;
        this.pending.delete(event.data.id);
        if (event.data.ok) {
          entry.resolve(event.data.result);
        } else {
          entry.reject(new Error(event.data.error || 'Worker disk operation failed'));
        }
      };
      this.worker.onerror = (err) => {
        for (const entry of this.pending.values()) {
          entry.reject(new Error(err.message || 'Disk worker crashed'));
        }
        this.pending.clear();
      };
    }
    return this.worker;
  }

  call<T = unknown>(payload: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      worker.postMessage({ ...payload, id }, transfer ?? []);
    });
  }
}

let nextDownloadAvailableAt = 0;

function fireBrowserDownload(file: Blob, filename: string): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function triggerBrowserDownload(file: Blob, filename: string): void {
  const now = Date.now();
  const delay = Math.max(0, nextDownloadAvailableAt - now);
  nextDownloadAvailableAt = Math.max(now, nextDownloadAvailableAt) + 220;
  if (delay === 0) {
    fireBrowserDownload(file, filename);
  } else {
    window.setTimeout(() => fireBrowserDownload(file, filename), delay);
  }
}

function openBlobInNewSheet(file: Blob): void {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function saveReceivedFile(file: Blob, filename: string): Promise<void> {
  if (!isIosStandalonePwa()) {
    triggerBrowserDownload(file, filename);
    return;
  }

  const shareFile =
    typeof File !== 'undefined' && file instanceof File && file.name === filename
      ? file
      : new File([file], filename, { type: file.type || 'application/octet-stream' });

  if (
    typeof navigator !== 'undefined' &&
    typeof navigator.share === 'function' &&
    (!navigator.canShare || navigator.canShare({ files: [shareFile] }))
  ) {
    try {
      await navigator.share({ files: [shareFile], title: filename });
      return;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
    }
  }

  openBlobInNewSheet(shareFile);
}

export class TransferReceiver {
  private readonly jobs = new Map<string, IncomingTransferJob>();
  private readonly tagIndex = new Map<number, IncomingTransferJob>();
  private readonly listeners = new Set<(snap: TransferProgressSnapshot) => void>();
  private readonly offerListeners = new Set<(snap: TransferProgressSnapshot) => void>();
  private readonly diskWorker = new DiskWorkerClient();

  onUpdate(fn: (snap: TransferProgressSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onIncomingOffer(fn: (snap: TransferProgressSnapshot) => void): () => void {
    this.offerListeners.add(fn);
    return () => this.offerListeners.delete(fn);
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

  cleanupCompletedCaches(): void {
    for (const job of this.jobs.values()) {
      if (job.status === 'completed' && (job.sinkKind === 'opfs-file' || job.sinkKind === 'opfs-zip')) {
        if (job.autoCleanupTimer) {
          clearTimeout(job.autoCleanupTimer);
          job.autoCleanupTimer = null;
        }
        if (job.downloadFile) {
          job.downloadFile = undefined;
          void this.cleanupJobFiles(job);
        }
      }
    }
  }

  getJob(transferId: string): TransferProgressSnapshot | undefined {
    const job = this.jobs.get(transferId);
    return job ? this.snapshot(job) : undefined;
  }

  async acceptOffer(
    transferId: string,
    overrideMode?: TransportMode,
    options?: { autoAccepted?: boolean },
  ): Promise<void> {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'waiting_accept') return;

    // Privacy invariant: receiver can downgrade 'lan-stream' -> 'webrtc',
    // but can never force a sender-requested 'webrtc' transfer onto relay.
    if (overrideMode === 'webrtc') {
      job.transportMode = 'webrtc';
    } else if (overrideMode === 'lan-stream' && job.transportMode === 'lan-stream') {
      job.transportMode = 'lan-stream';
    }

    const w = window as unknown as {
      showSaveFilePicker?: (opts: Record<string, unknown>) => Promise<FileSystemFileHandleLike>;
      showDirectoryPicker?: (opts: Record<string, unknown>) => Promise<FileSystemDirectoryHandleLike>;
    };

    const canUsePicker = !options?.autoAccepted;
    const hasFsaFile = canUsePicker && typeof w.showSaveFilePicker === 'function';
    const iosStandalone = isIosStandalonePwa();
    const useNativeRelay =
      !iosStandalone &&
      job.transportMode === 'lan-stream' &&
      !job.isFolder &&
      job.files.length === 1 &&
      !hasFsaFile &&
      (isAppleSafariBrowser() || job.files[0].size > 128 * 1024 * 1024);

    if (useNativeRelay) {
      const file = job.files[0];
      job.sinkKind = 'relay-native';
      job.relayMode = 'native';
      job.streamNonce = crypto.randomUUID();
      const token = `${job.streamNonce}_0_0`;
      job.activeRelayToken = token;
      job.status = 'transferring';
      job.speedMeter.reset(0);
      this.startTelemetry(job);

      job.transport.sendControl({
        type: 'accept',
        transferId,
        startFileIndex: 0,
        startOffset: 0,
        transportMode: 'lan-stream',
        streamNonce: job.streamNonce,
        relayMode: 'native',
      });

      const downloadUrl = `/api/relay/${encodeURIComponent(token)}?download=1&name=${encodeURIComponent(file.name)}&size=${file.size}`;
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = file.name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();

      this.startNativeRelayPoller(job, token, 0);
      this.emit(this.snapshot(job));
      return;
    }

    try {
      if (!job.isFolder && job.files.length === 1 && hasFsaFile) {
        const handle = await w.showSaveFilePicker!({ suggestedName: job.files[0].name });
        job.sinkKind = 'fsa-file';
        job.fsaSingleFileHandle = handle;
      } else if (
        canUsePicker &&
        (job.isFolder || job.files.length > 1) &&
        typeof w.showDirectoryPicker === 'function'
      ) {
        const dirHandle = await w.showDirectoryPicker({ mode: 'readwrite' });
        job.sinkKind = 'fsa-dir';
        job.fsaDirHandle = dirHandle;
      } else if (typeof navigator.storage?.getDirectory === 'function') {
        if (job.isFolder || job.files.length > 1) {
          job.sinkKind = 'opfs-zip';
          const zipName = `${job.rootName || 'SendAny-Files'}.zip`;
          job.opfsZipKey = `${job.opfsKeyPrefix}__zip`;
          await this.diskWorker.call({
            op: 'openZip',
            key: job.opfsZipKey,
            filename: zipName,
          });
          job.downloadFilename = zipName;
        } else {
          job.sinkKind = 'opfs-file';
        }
      } else {
        job.sinkKind = 'blob';
        job.completedBlobs = [];
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (typeof navigator.storage?.getDirectory === 'function') {
        try {
          if (job.isFolder || job.files.length > 1) {
            job.sinkKind = 'opfs-zip';
            const zipName = `${job.rootName || 'SendAny-Files'}.zip`;
            job.opfsZipKey = `${job.opfsKeyPrefix}__zip`;
            await this.diskWorker.call({
              op: 'openZip',
              key: job.opfsZipKey,
              filename: zipName,
            });
            job.downloadFilename = zipName;
          } else {
            job.sinkKind = 'opfs-file';
          }
        } catch {
          job.sinkKind = 'blob';
          job.completedBlobs = [];
        }
      } else {
        job.sinkKind = 'blob';
        job.completedBlobs = [];
      }
    }

    try {
      await this.openFileAtIndex(job, 0, true);
    } catch (err) {
      console.warn('Primary disk sink unavailable, falling back to Blob assembly:', err);
      job.sinkKind = 'blob';
      job.completedBlobs = [];
      await this.openFileAtIndex(job, 0, true);
    }

    job.status = 'transferring';
    job.speedMeter.reset(0);
    this.startTelemetry(job);

    if (job.transportMode === 'lan-stream') {
      job.relayMode = 'fetch';
      job.streamNonce = crypto.randomUUID();
      job.transport.sendControl({
        type: 'accept',
        transferId,
        startFileIndex: 0,
        startOffset: 0,
        transportMode: 'lan-stream',
        streamNonce: job.streamNonce,
        relayMode: 'fetch',
      });
      void this.runRelayFetchForFile(job, 0, 0);
    } else {
      job.transport.sendControl({
        type: 'accept',
        transferId,
        startFileIndex: 0,
        startOffset: 0,
        transportMode: 'webrtc',
      });
    }
    this.emit(this.snapshot(job));
  }

  private abortActiveRelay(job: IncomingTransferJob): void {
    if (job.relayAbort) {
      job.relayAbort.abort();
      job.relayAbort = null;
    }
    this.stopNativeRelayPoller(job);
  }

  private stopNativeRelayPoller(job: IncomingTransferJob): void {
    if (job.nativePollTimer !== null) {
      clearInterval(job.nativePollTimer);
      job.nativePollTimer = null;
    }
  }

  private startNativeRelayPoller(
    job: IncomingTransferJob,
    token: string,
    fileIndex: number,
  ): void {
    this.stopNativeRelayPoller(job);
    const fileMeta = job.files[fileIndex];
    if (!fileMeta) return;
    let busy = false;

    job.nativePollTimer = window.setInterval(async () => {
      if (busy) return;
      if (job.status !== 'transferring' && job.status !== 'verifying') return;
      if (job.activeRelayToken !== token) return;
      busy = true;
      try {
        const resp = await fetch(`/api/relay/${encodeURIComponent(token)}/progress`, {
          cache: 'no-store',
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as {
          found: boolean;
          deliveredBytes: number;
          done: boolean;
          failed: boolean;
        };
        if (!data.found) return;
        if (job.status !== 'transferring' && job.status !== 'verifying') return;

        job.bytesReceivedForCurrentFile = Math.max(
          job.bytesReceivedForCurrentFile,
          Math.min(fileMeta.size, data.deliveredBytes),
        );
        job.contiguousFlushedBytes = job.bytesReceivedForCurrentFile;
        this.maybeSendAck(job, true);

        if (data.failed) {
          this.stopNativeRelayPoller(job);
          this.stopTelemetry(job);
          job.status = 'error';
          job.speedBps = 0;
          job.etaSeconds = null;
          job.errorMessage = t('高速中转流传输中断', 'LAN Relay stream interrupted');
          this.emit(this.snapshot(job));
          return;
        }

        if (data.done && data.deliveredBytes >= fileMeta.size) {
          this.stopNativeRelayPoller(job);
          this.stopTelemetry(job);
          job.activeRelayToken = null;
          job.verifiedCount = 1;
          job.completedPriorBytes = fileMeta.size;
          job.sinkSummary = t('已通过浏览器原生流式下载保存', 'Saved via native stream');
          job.status = 'completed';
          job.completedAt = Date.now();
          job.speedBps = 0;
          job.etaSeconds = 0;
          job.transport.sendControl({
            type: 'file_verified',
            transferId: job.transferId,
            fileIndex,
            ok: true,
          });
          this.emit(this.snapshot(job));
        }
      } catch {
        // transient poll error ignored until next interval
      } finally {
        busy = false;
      }
    }, 250);
  }

  rejectOffer(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job) return;
    job.status = 'rejected';
    this.stopTelemetry(job);
    job.transport.sendControl({ type: 'reject', transferId });
    this.emit(this.snapshot(job));
  }

  pause(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'transferring') return;
    if (job.sinkKind === 'relay-native') return;
    job.status = 'paused';
    this.abortActiveRelay(job);
    job.speedBps = 0;
    job.etaSeconds = null;
    this.stopTelemetry(job);
    const meta = job.files[job.currentFileIndex];
    if (meta) {
      this.chainJob(job, () => this.flushFsaWriteBatch(job, meta));
    }
    job.transport.sendControl({ type: 'pause', transferId });
    this.emit(this.snapshot(job));
  }

  resume(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'paused') return;
    if (job.sinkKind === 'relay-native') return;
    this.chainJob(job, async () => {
      const meta = job.files[job.currentFileIndex];
      if (meta) {
        await this.flushFsaWriteBatch(job, meta);
      }
      job.inProgressBlocks.clear();
      job.completedSeqBlocks.clear();
      job.bytesReceivedForCurrentFile = job.contiguousFlushedBytes;
      job.lastAckedTotalBytes = job.contiguousFlushedBytes;
      job.status = 'transferring';
      job.speedMeter.reset(job.completedPriorBytes + job.contiguousFlushedBytes);
      this.startTelemetry(job);
      if (job.transportMode === 'lan-stream') {
        job.streamNonce = crypto.randomUUID();
        void this.runRelayFetchForFile(job, job.currentFileIndex, job.contiguousFlushedBytes);
      }
      job.transport.sendControl({
        type: 'resume',
        transferId,
        fileIndex: job.currentFileIndex,
        offset: job.contiguousFlushedBytes,
        streamNonce: job.transportMode === 'lan-stream' ? job.streamNonce : undefined,
      });
      this.emit(this.snapshot(job));
    });
  }

  cancel(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status === 'completed' || job.status === 'cancelled') return;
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
    this.chainJob(job, () => this.cleanupJobFiles(job));
    this.emit(this.snapshot(job));
  }

  private chainJob(job: IncomingTransferJob, fn: () => Promise<void>): void {
    job.pendingChain = job.pendingChain.then(fn).catch((err) => {
      job.status = 'error';
      job.speedBps = 0;
      this.stopTelemetry(job);
      job.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit(this.snapshot(job));
    });
  }

  private startTelemetry(job: IncomingTransferJob): void {
    this.stopTelemetry(job);
    job.telemetryTimer = window.setInterval(() => {
      this.tickTelemetry(job);
    }, 250);
  }

  private stopTelemetry(job: IncomingTransferJob): void {
    if (job.telemetryTimer !== null) {
      clearInterval(job.telemetryTimer);
      job.telemetryTimer = null;
    }
  }

  private tickTelemetry(job: IncomingTransferJob): void {
    if (job.status !== 'transferring' && job.status !== 'verifying') return;
    const currentProgress = Math.max(job.contiguousFlushedBytes, job.bytesReceivedForCurrentFile);
    const totalRecv = Math.min(job.totalBytes, job.completedPriorBytes + currentProgress);
    const now = performance.now();
    job.speedBps = job.speedMeter.record(totalRecv, now);
    const remaining = Math.max(0, job.totalBytes - totalRecv);
    job.etaSeconds = job.speedBps > 0 ? remaining / job.speedBps : null;
    this.emit(this.snapshot(job));
  }

  private maybeSendAck(job: IncomingTransferJob, force = false): void {
    const now = performance.now();
    const byteDelta = job.bytesReceivedForCurrentFile - job.lastAckedTotalBytes;
    const flushedDelta = job.contiguousFlushedBytes - job.lastAckedOffset;
    if (
      !force &&
      byteDelta < ACK_INTERVAL_BYTES &&
      flushedDelta < ACK_INTERVAL_BYTES &&
      (now - job.lastAckSentAt < ACK_INTERVAL_MS || byteDelta <= 0)
    ) {
      return;
    }
    job.lastAckSentAt = now;
    job.lastAckedOffset = job.contiguousFlushedBytes;
    job.lastAckedTotalBytes = job.bytesReceivedForCurrentFile;
    job.transport.sendControl({
      type: 'ack',
      transferId: job.transferId,
      fileIndex: job.currentFileIndex,
      ackOffset: job.contiguousFlushedBytes,
      receivedBytes: job.bytesReceivedForCurrentFile,
    });
  }

  private async flushFsaWriteBatch(job: IncomingTransferJob, fileMeta: OfferFileMeta): Promise<void> {
    if (job.fsaWriteBatch.length === 0 || !job.activeWritable) return;
    const batch = job.fsaWriteBatch.splice(0, job.fsaWriteBatch.length);
    batch.sort((a, b) => a.blockStart - b.blockStart);

    let i = 0;
    while (i < batch.length) {
      const startPos = batch[i].blockStart;
      let totalLen = batch[i].data.byteLength;
      let j = i + 1;
      while (j < batch.length && batch[j].blockStart === startPos + totalLen) {
        totalLen += batch[j].data.byteLength;
        j++;
      }

      if (j === i + 1) {
        await job.activeWritable.write({
          type: 'write',
          position: startPos,
          data: batch[i].data,
        });
      } else {
        const combined = new Uint8Array(totalLen);
        let offset = 0;
        for (let k = i; k < j; k++) {
          combined.set(batch[k].data, offset);
          offset += batch[k].data.byteLength;
        }
        await job.activeWritable.write({
          type: 'write',
          position: startPos,
          data: combined,
        });
      }

      for (let k = i; k < j; k++) {
        job.flushedBlocks.add(batch[k].blockIndex);
      }
      i = j;
    }

    this.advanceContiguousProgress(job, fileMeta);
  }

  handleBinaryChunk(buffer: ArrayBuffer): void {
    const frame = decodeFileChunkFrame(buffer);
    const job = this.tagIndex.get(frame.transferTag);
    if (!job) return;
    if (job.status !== 'transferring' && job.status !== 'paused') return;
    if (frame.fileIndex < job.currentFileIndex) return;

    if (frame.fileIndex > job.currentFileIndex) {
      let list = job.pendingFutureFileChunks.get(frame.fileIndex);
      if (!list) {
        list = [];
        job.pendingFutureFileChunks.set(frame.fileIndex, list);
      }
      list.push(buffer.slice(0));
      return;
    }

    this.processChunkForCurrentFile(job, frame);
  }

  private processChunkForCurrentFile(job: IncomingTransferJob, frame: DecodedChunkFrame): void {
    if (frame.fileIndex !== job.currentFileIndex) return;
    const fileMeta = job.files[job.currentFileIndex];
    if (!fileMeta) return;

    const blockIndex = Math.floor(frame.offset / BLOCK_SIZE);
    if (blockIndex < job.nextContiguousBlock || job.flushedBlocks.has(blockIndex)) {
      return;
    }

    const blockStart = blockIndex * BLOCK_SIZE;
    const expectedLen = Math.min(BLOCK_SIZE, fileMeta.size - blockStart);
    if (expectedLen <= 0 || frame.offset < blockStart || frame.offset + frame.payload.byteLength > blockStart + expectedLen) {
      return;
    }

    let block = job.inProgressBlocks.get(blockIndex);
    if (!block) {
      block = {
        blockStart,
        expectedLen,
        receivedLen: 0,
        seenOffsets: new Set(),
        data: new Uint8Array(expectedLen),
      };
      job.inProgressBlocks.set(blockIndex, block);
    }

    if (block.seenOffsets.has(frame.offset)) {
      return;
    }
    block.seenOffsets.add(frame.offset);
    block.data.set(frame.payload, frame.offset - blockStart);
    block.receivedLen += frame.payload.byteLength;
    job.bytesReceivedForCurrentFile += frame.payload.byteLength;
    this.maybeSendAck(job);

    if (block.receivedLen < block.expectedLen) {
      return;
    }

    // Complete 2 MiB block reassembled! Kick off zero-copy hardware SHA-256 and coalesce disk write.
    job.inProgressBlocks.delete(blockIndex);
    const completedData = block.data;
    const hashPromise = sha256Block(completedData);
    this.enqueueCompletedBlock(job, frame.fileIndex, fileMeta, blockIndex, blockStart, completedData, hashPromise);
  }

  private enqueueCompletedBlock(
    job: IncomingTransferJob,
    fileIndex: number,
    fileMeta: OfferFileMeta,
    blockIndex: number,
    blockStart: number,
    completedData: Uint8Array<ArrayBuffer>,
    hashPromise: Promise<Uint8Array>,
  ): void {
    this.chainJob(job, async () => {
      if (job.status !== 'transferring' && job.status !== 'paused') return;
      if (fileIndex !== job.currentFileIndex) return;
      if (job.flushedBlocks.has(blockIndex)) return;

      // Capture digest BEFORE transferring buffer ownership to Web Worker
      const digest = await hashPromise;
      job.blockDigests.set(blockIndex, digest);

      if (job.sinkKind === 'fsa-file' || job.sinkKind === 'fsa-dir') {
        if (!job.activeWritable) return;
        job.fsaWriteBatch.push({ blockIndex, blockStart, data: completedData });
        if (job.fsaWriteBatch.length >= FSA_COALESCE_BLOCKS) {
          await this.flushFsaWriteBatch(job, fileMeta);
        }
      } else if (job.sinkKind === 'opfs-file') {
        const key = `${job.opfsKeyPrefix}__${fileIndex}`;
        await this.diskWorker.call(
          {
            op: 'writeChunk',
            key,
            offset: blockStart,
            bytes: completedData.buffer,
            hashData: false,
          },
          [completedData.buffer],
        );
        job.flushedBlocks.add(blockIndex);
        this.advanceContiguousProgress(job, fileMeta);
      } else {
        // Sequential sinks (opfs-zip / blob): buffer completed blocks briefly and flush in order
        job.completedSeqBlocks.set(blockIndex, completedData);
        while (job.completedSeqBlocks.has(job.nextContiguousBlock)) {
          const seqIdx = job.nextContiguousBlock;
          const seqData = job.completedSeqBlocks.get(seqIdx)!;
          job.completedSeqBlocks.delete(seqIdx);

          if (job.sinkKind === 'opfs-zip' && job.opfsZipKey) {
            await this.diskWorker.call(
              {
                op: 'zipWriteChunk',
                key: job.opfsZipKey,
                bytes: seqData.buffer,
                skipSha256: true,
              },
              [seqData.buffer],
            );
          } else if (job.sinkKind === 'blob') {
            job.activeBlobChunks?.push(seqData);
          }

          job.flushedBlocks.add(seqIdx);
          this.advanceContiguousProgress(job, fileMeta);
        }
      }

      if (job.contiguousFlushedBytes - job.lastAckedOffset >= ACK_INTERVAL_BYTES) {
        this.maybeSendAck(job, true);
      }

      const pendingSha = job.pendingFileDoneByIndex.get(job.currentFileIndex);
      const relayReady =
        job.transportMode !== 'lan-stream' ||
        job.relayMode !== 'fetch' ||
        job.relayStreamEofFiles.has(job.currentFileIndex);
      if (
        pendingSha !== undefined &&
        relayReady &&
        (job.contiguousFlushedBytes >= fileMeta.size || job.bytesReceivedForCurrentFile >= fileMeta.size)
      ) {
        await this.flushFsaWriteBatch(job, fileMeta);
        if (job.contiguousFlushedBytes >= fileMeta.size) {
          job.pendingFileDoneByIndex.delete(job.currentFileIndex);
          await this.finalizeCurrentFile(job, job.currentFileIndex, pendingSha);
        }
      }
    });
  }

  private async runRelayFetchForFile(
    job: IncomingTransferJob,
    fileIndex: number,
    startOffset: number,
  ): Promise<void> {
    const fileMeta = job.files[fileIndex];
    if (!fileMeta) return;

    const token = `${job.streamNonce}_${fileIndex}_${startOffset}`;
    job.activeRelayToken = token;
    job.relayAbort?.abort();
    const abort = new AbortController();
    job.relayAbort = abort;

    try {
      const resp = await fetch(`/api/relay/${encodeURIComponent(token)}`, {
        signal: abort.signal,
        cache: 'no-store',
      });
      if (!resp.ok) {
        throw new Error(t(`高速中转流读取失败 (HTTP ${resp.status})`, `LAN Relay stream error (HTTP ${resp.status})`));
      }

      let offset = startOffset;
      let curBlockIndex = Math.floor(offset / BLOCK_SIZE);
      let curBlock: Uint8Array<ArrayBuffer> | null = null;
      let curBlockPos = 0;

      const reader = resp.body?.getReader();
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (job.status !== 'transferring' || fileIndex !== job.currentFileIndex) {
            await reader.cancel().catch(() => undefined);
            return;
          }

          let chunkPos = 0;
          while (chunkPos < value.byteLength) {
            if (!curBlock) {
              const blockStart = curBlockIndex * BLOCK_SIZE;
              const expectedLen = Math.min(BLOCK_SIZE, fileMeta.size - blockStart);
              if (expectedLen <= 0) break;
              curBlock = new Uint8Array(expectedLen);
              curBlockPos = 0;
            }
            const take = Math.min(value.byteLength - chunkPos, curBlock.byteLength - curBlockPos);
            curBlock.set(value.subarray(chunkPos, chunkPos + take), curBlockPos);
            chunkPos += take;
            curBlockPos += take;
            offset += take;
            job.bytesReceivedForCurrentFile = offset;
            this.maybeSendAck(job);

            if (curBlockPos === curBlock.byteLength) {
              const completed = curBlock;
              const blockIdx = curBlockIndex;
              const blockStart = blockIdx * BLOCK_SIZE;
              curBlock = null;
              curBlockPos = 0;
              curBlockIndex += 1;
              this.enqueueCompletedBlock(
                job,
                fileIndex,
                fileMeta,
                blockIdx,
                blockStart,
                completed,
                sha256Block(completed),
              );
            }
          }
        }
      }

      if (offset < fileMeta.size) {
        throw new Error(t(`高速中转流提前中断（${offset}/${fileMeta.size}）`, `LAN Relay stream ended early (${offset}/${fileMeta.size})`));
      }

      this.chainJob(job, async () => {
        if (job.status !== 'transferring' && job.status !== 'paused') return;
        if (fileIndex !== job.currentFileIndex) return;
        job.relayStreamEofFiles.add(fileIndex);
        job.activeRelayToken = null;
        await this.flushFsaWriteBatch(job, fileMeta);
        this.maybeSendAck(job, true);
        const pendingSha = job.pendingFileDoneByIndex.get(fileIndex);
        if (pendingSha !== undefined && job.contiguousFlushedBytes >= fileMeta.size) {
          job.pendingFileDoneByIndex.delete(fileIndex);
          await this.finalizeCurrentFile(job, fileIndex, pendingSha);
        }
      });
    } catch (err) {
      if (abort.signal.aborted || job.status === 'paused' || job.status === 'cancelled') {
        return;
      }
      job.status = 'error';
      job.speedBps = 0;
      job.etaSeconds = null;
      this.stopTelemetry(job);
      job.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit(this.snapshot(job));
    } finally {
      if (job.relayAbort === abort) {
        job.relayAbort = null;
      }
    }
  }

  private advanceContiguousProgress(job: IncomingTransferJob, fileMeta: OfferFileMeta): void {
    while (job.flushedBlocks.has(job.nextContiguousBlock)) {
      const start = job.nextContiguousBlock * BLOCK_SIZE;
      const len = Math.min(BLOCK_SIZE, Math.max(0, fileMeta.size - start));
      job.contiguousFlushedBytes = Math.min(fileMeta.size, start + len);
      job.nextContiguousBlock += 1;
    }
  }

  handleControl(transport: PeerTransport, msg: ControlMessage): void {
    switch (msg.type) {
      case 'offer': {
        const job: IncomingTransferJob = {
          transferId: msg.transferId,
          transferTag: msg.transferTag,
          transport,
          transportMode: msg.transportMode ?? 'webrtc',
          relayMode: 'fetch',
          streamNonce: '',
          relayAbort: null,
          nativePollTimer: null,
          activeRelayToken: null,
          relayStreamEofFiles: new Set(),
          isFolder: msg.isFolder,
          rootName: msg.rootName,
          files: msg.files,
          totalBytes: msg.totalBytes,
          status: 'waiting_accept',
          sinkKind: 'opfs-file',
          opfsKeyPrefix: msg.transferId,
          opfsCompletedFiles: [],
          currentFileIndex: 0,
          inProgressBlocks: new Map(),
          flushedBlocks: new Set(),
          completedSeqBlocks: new Map(),
          blockDigests: new Map(),
          nextContiguousBlock: 0,
          contiguousFlushedBytes: 0,
          lastAckedOffset: 0,
          lastAckedTotalBytes: 0,
          lastAckSentAt: performance.now(),
          bytesReceivedForCurrentFile: 0,
          completedPriorBytes: 0,
          verifiedCount: 0,
          speedBps: 0,
          etaSeconds: null,
          speedMeter: new SlidingSpeedMeter(2000),
          telemetryTimer: null,
          fsaWriteBatch: [],
          pendingChain: Promise.resolve(),
          pendingFileDoneByIndex: new Map(),
          pendingFutureFileChunks: new Map(),
        };
        this.jobs.set(msg.transferId, job);
        this.tagIndex.set(msg.transferTag, job);
        const snap = this.snapshot(job);
        this.emit(snap);
        for (const fn of this.offerListeners) fn(snap);
        break;
      }

      case 'pause': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        this.abortActiveRelay(job);
        this.chainJob(job, async () => {
          const meta = job.files[job.currentFileIndex];
          if (meta) {
            await this.flushFsaWriteBatch(job, meta);
          }
          if (job.status === 'transferring') {
            job.status = 'paused';
            job.speedBps = 0;
            job.etaSeconds = null;
            this.stopTelemetry(job);
            this.emit(this.snapshot(job));
          }
        });
        break;
      }

      case 'resume': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        this.chainJob(job, async () => {
          if (job.status === 'paused') {
            job.inProgressBlocks.clear();
            job.completedSeqBlocks.clear();
            job.bytesReceivedForCurrentFile = job.contiguousFlushedBytes;
            job.lastAckedTotalBytes = job.contiguousFlushedBytes;
            job.status = 'transferring';
            job.speedMeter.reset(job.completedPriorBytes + job.contiguousFlushedBytes);
            this.startTelemetry(job);
            if (job.transportMode === 'lan-stream' && msg.streamNonce) {
              job.streamNonce = msg.streamNonce;
              void this.runRelayFetchForFile(job, job.currentFileIndex, job.contiguousFlushedBytes);
            }
            this.emit(this.snapshot(job));
          }
        });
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
        this.chainJob(job, () => this.cleanupJobFiles(job));
        this.emit(this.snapshot(job));
        break;
      }

      case 'file_done': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        this.chainJob(job, async () => {
          const expectedFile = job.files[msg.fileIndex];
          if (msg.fileIndex === job.currentFileIndex && expectedFile) {
            await this.flushFsaWriteBatch(job, expectedFile);
          }
          const relayStillReading =
            job.transportMode === 'lan-stream' &&
            job.relayMode === 'fetch' &&
            !job.relayStreamEofFiles.has(msg.fileIndex);
          if (
            msg.fileIndex > job.currentFileIndex ||
            (msg.fileIndex === job.currentFileIndex &&
              expectedFile &&
              (job.contiguousFlushedBytes < expectedFile.size || relayStillReading))
          ) {
            job.pendingFileDoneByIndex.set(msg.fileIndex, msg.sha256);
            return;
          }
          await this.finalizeCurrentFile(job, msg.fileIndex, msg.sha256);
        });
        break;
      }

      case 'resume_query': {
        const job = this.jobs.get(msg.transferId);
        if (!job) {
          transport.sendControl({
            type: 'resume_state',
            transferId: msg.transferId,
            canResume: false,
            fileIndex: 0,
            offset: 0,
          });
          return;
        }
        job.transport = transport;
        this.abortActiveRelay(job);
        this.chainJob(job, async () => {
          const meta = job.files[job.currentFileIndex];
          if (meta) {
            await this.flushFsaWriteBatch(job, meta);
          }
          const canResume =
            job.sinkKind !== 'opfs-zip' &&
            job.sinkKind !== 'blob' &&
            job.sinkKind !== 'relay-native' &&
            (job.status === 'paused' || job.status === 'transferring' || job.status === 'error');

          if (canResume && job.sinkKind === 'opfs-file' && job.blockDigests.size < job.nextContiguousBlock) {
            const key = `${job.opfsKeyPrefix}__${job.currentFileIndex}`;
            for (let b = 0; b < job.nextContiguousBlock; b++) {
              if (!job.blockDigests.has(b)) {
                const start = b * BLOCK_SIZE;
                const res = await this.diskWorker.call<{ bytes: ArrayBuffer }>({
                  op: 'readRange',
                  key,
                  offset: start,
                  length: BLOCK_SIZE,
                });
                job.blockDigests.set(b, await sha256Block(new Uint8Array(res.bytes)));
              }
            }
          }

          let resumeNonce: string | undefined;
          if (canResume) {
            job.inProgressBlocks.clear();
            job.completedSeqBlocks.clear();
            job.bytesReceivedForCurrentFile = job.contiguousFlushedBytes;
            job.lastAckedTotalBytes = job.contiguousFlushedBytes;
            job.status = 'transferring';
            job.errorMessage = undefined;
            job.speedMeter.reset(job.completedPriorBytes + job.contiguousFlushedBytes);
            this.startTelemetry(job);
            if (job.transportMode === 'lan-stream') {
              job.streamNonce = crypto.randomUUID();
              resumeNonce = job.streamNonce;
              void this.runRelayFetchForFile(job, job.currentFileIndex, job.contiguousFlushedBytes);
            }
            this.emit(this.snapshot(job));
          }
          transport.sendControl({
            type: 'resume_state',
            transferId: job.transferId,
            canResume,
            fileIndex: job.currentFileIndex,
            offset: job.contiguousFlushedBytes,
            streamNonce: resumeNonce,
          });
        });
        break;
      }

      default:
        break;
    }
  }

  onPeerDisconnected(peerId: string): void {
    for (const job of this.jobs.values()) {
      if (job.transport.peerId === peerId && job.status === 'transferring') {
        job.status = 'paused';
        this.abortActiveRelay(job);
        job.speedBps = 0;
        job.etaSeconds = null;
        this.stopTelemetry(job);
        this.emit(this.snapshot(job));
      }
    }
  }

  private async openFileAtIndex(
    job: IncomingTransferJob,
    index: number,
    truncate: boolean,
  ): Promise<void> {
    const fileMeta = job.files[index];
    if (!fileMeta) return;

    if (job.sinkKind === 'fsa-file' && job.fsaSingleFileHandle) {
      job.activeWritable = await job.fsaSingleFileHandle.createWritable({ keepExistingData: !truncate });
    } else if (job.sinkKind === 'fsa-dir' && job.fsaDirHandle) {
      const handle = await this.resolveNestedDirHandle(job.fsaDirHandle, fileMeta.relativePath);
      job.activeWritable = await handle.createWritable({ keepExistingData: !truncate });
    } else if (job.sinkKind === 'opfs-file') {
      const key = `${job.opfsKeyPrefix}__${index}`;
      await this.diskWorker.call({
        op: 'openFile',
        key,
        filename: fileMeta.name,
        truncate,
      });
    } else if (job.sinkKind === 'opfs-zip' && job.opfsZipKey) {
      await this.diskWorker.call({
        op: 'zipBeginEntry',
        key: job.opfsZipKey,
        relativePath: fileMeta.relativePath,
        expectedSize: fileMeta.size,
      });
    } else {
      job.activeBlobChunks = [];
    }
  }

  private async finalizeCurrentFile(
    job: IncomingTransferJob,
    fileIndex: number,
    expectedSha256: string,
  ): Promise<void> {
    if (fileIndex !== job.currentFileIndex) return;
    const fileMeta = job.files[fileIndex];
    if (!fileMeta) return;

    await this.flushFsaWriteBatch(job, fileMeta);

    const numBlocks = fileMeta.size === 0 ? 0 : Math.ceil(fileMeta.size / BLOCK_SIZE);
    const orderedDigests: Uint8Array[] = [];
    for (let b = 0; b < numBlocks; b++) {
      const d = job.blockDigests.get(b);
      if (!d) {
        job.status = 'error';
        job.speedBps = 0;
        this.stopTelemetry(job);
        job.errorMessage = t(`${fileMeta.name} 缺少分块校验数据 (#${b})`, `${fileMeta.name} missing block checksum (#${b})`);
        this.emit(this.snapshot(job));
        return;
      }
      orderedDigests.push(d);
    }

    const actualSha256 = await finalizeBlockTreeHash(orderedDigests);

    if (job.sinkKind === 'fsa-file' || job.sinkKind === 'fsa-dir') {
      await job.activeWritable?.close();
      job.activeWritable = undefined;
    } else if (job.sinkKind === 'opfs-file') {
      const key = `${job.opfsKeyPrefix}__${fileIndex}`;
      const res = await this.diskWorker.call<{ sha256: string; file: File }>({
        op: 'finalizeFile',
        key,
        skipSha256: true,
      });
      job.opfsCompletedFiles.push({ name: fileMeta.name, key, file: res.file });
      job.downloadFile = res.file;
      job.downloadFilename = fileMeta.name;
    } else if (job.sinkKind === 'opfs-zip' && job.opfsZipKey) {
      await this.diskWorker.call({
        op: 'zipEndEntry',
        key: job.opfsZipKey,
        skipSha256: true,
      });
    } else {
      const blob = new Blob(job.activeBlobChunks ?? [], { type: fileMeta.mime });
      job.activeBlobChunks = undefined;
      job.completedBlobs?.push({ file: fileMeta, blob });
      if (job.files.length === 1) {
        job.downloadFile = new File([blob], fileMeta.name, { type: fileMeta.mime });
        job.downloadFilename = fileMeta.name;
      }
    }

    const ok = actualSha256 === expectedSha256;
    job.transport.sendControl({
      type: 'file_verified',
      transferId: job.transferId,
      fileIndex,
      ok,
      actualSha256,
    });

    if (!ok) {
      job.status = 'error';
      job.speedBps = 0;
      this.stopTelemetry(job);
      job.errorMessage = t(`${fileMeta.name} 完整性校验失败，文件可能已损坏`, `${fileMeta.name} checksum failed; file may be corrupted`);
      this.emit(this.snapshot(job));
      return;
    }

    job.verifiedCount += 1;
    job.completedPriorBytes += fileMeta.size;
    job.currentFileIndex += 1;
    job.inProgressBlocks.clear();
    job.flushedBlocks.clear();
    job.completedSeqBlocks.clear();
    job.blockDigests.clear();
    job.fsaWriteBatch = [];
    job.nextContiguousBlock = 0;
    job.contiguousFlushedBytes = 0;
    job.lastAckedOffset = 0;
    job.lastAckedTotalBytes = 0;
    job.bytesReceivedForCurrentFile = 0;

    if (job.currentFileIndex < job.files.length) {
      await this.openFileAtIndex(job, job.currentFileIndex, true);

      if (job.transportMode === 'lan-stream' && job.relayMode === 'fetch') {
        void this.runRelayFetchForFile(job, job.currentFileIndex, 0);
      } else {
        // Drain any chunks for this file that arrived while the previous file was finalizing
        const queued = job.pendingFutureFileChunks.get(job.currentFileIndex);
        if (queued && queued.length > 0) {
          job.pendingFutureFileChunks.delete(job.currentFileIndex);
          for (const buf of queued) {
            this.processChunkForCurrentFile(job, decodeFileChunkFrame(buf));
          }
        }
      }

      const nextSha = job.pendingFileDoneByIndex.get(job.currentFileIndex);
      const nextFile = job.files[job.currentFileIndex];
      const nextRelayReady =
        job.transportMode !== 'lan-stream' ||
        job.relayMode !== 'fetch' ||
        job.relayStreamEofFiles.has(job.currentFileIndex);
      if (nextSha !== undefined && nextFile && nextFile.size === 0 && nextRelayReady) {
        job.pendingFileDoneByIndex.delete(job.currentFileIndex);
        await this.finalizeCurrentFile(job, job.currentFileIndex, nextSha);
        return;
      }
      this.emit(this.snapshot(job));
      return;
    }

    const iosStandalone = isIosStandalonePwa();

    if (job.sinkKind === 'fsa-dir') {
      job.sinkSummary = t('已写入所选文件夹', 'Saved to folder');
    } else if (job.sinkKind === 'fsa-file') {
      job.sinkSummary = t('已保存至所选文件', 'Saved to file');
    } else if (job.sinkKind === 'opfs-zip' && job.opfsZipKey) {
      const res = await this.diskWorker.call<{ file: File }>({
        op: 'zipFinalize',
        key: job.opfsZipKey,
      });
      job.downloadFile = res.file;
      if (iosStandalone) {
        job.sinkSummary = t('已接收 · 点保存导出 ZIP', 'Received · Tap Save for ZIP');
      } else {
        job.sinkSummary = t('已打包为 ZIP 下载', 'Saved as ZIP');
        triggerBrowserDownload(res.file, job.downloadFilename || 'SendAny-Files.zip');
      }
    } else if (job.sinkKind === 'opfs-file' && job.downloadFile) {
      if (iosStandalone) {
        job.sinkSummary = t('已接收 · 点保存存入文件/相册', 'Received · Tap Save to export');
      } else {
        job.sinkSummary = t('已完成下载', 'Saved');
        triggerBrowserDownload(job.downloadFile, job.downloadFilename || fileMeta.name);
      }
    } else if (job.sinkKind === 'blob' && job.completedBlobs) {
      if (iosStandalone) {
        if (!job.downloadFile && job.completedBlobs[0]) {
          const first = job.completedBlobs[0];
          job.downloadFile = new File([first.blob], first.file.name, { type: first.file.mime });
          job.downloadFilename = first.file.name;
        }
        job.sinkSummary = t('已接收 · 点保存存入文件/相册', 'Received · Tap Save to export');
      } else {
        job.sinkSummary = t('已完成下载', 'Saved');
        for (const entry of job.completedBlobs) {
          triggerBrowserDownload(entry.blob, entry.file.name);
        }
      }
    }

    if (
      !job.isFolder &&
      job.files.length >= 1 &&
      !job.previewUrl &&
      isImageFile(job.files[0].name, job.files[0].mime) &&
      typeof URL.createObjectURL === 'function'
    ) {
      try {
        if (job.sinkKind === 'opfs-file' && job.downloadFile) {
          job.previewUrl = URL.createObjectURL(job.downloadFile);
        } else if (job.sinkKind === 'blob' && job.completedBlobs?.[0]?.blob) {
          job.previewUrl = URL.createObjectURL(job.completedBlobs[0].blob);
        } else if (job.sinkKind === 'fsa-file' && job.fsaSingleFileHandle) {
          const savedFile = await job.fsaSingleFileHandle.getFile();
          job.previewUrl = URL.createObjectURL(savedFile);
        }
      } catch {
        // Ignore thumbnail generation failures on restricted handles
      }
    }

    job.status = 'completed';
    job.completedAt = Date.now();
    job.speedBps = 0;
    job.etaSeconds = 0;
    this.stopTelemetry(job);

    if (job.sinkKind === 'opfs-file' || job.sinkKind === 'opfs-zip') {
      if (job.autoCleanupTimer) {
        clearTimeout(job.autoCleanupTimer);
      }
      const cleanupDelayMs = iosStandalone ? 10 * 60_000 : 120_000;
      job.autoCleanupTimer = window.setTimeout(() => {
        job.autoCleanupTimer = null;
        if (job.downloadFile) {
          job.downloadFile = undefined;
          void this.cleanupJobFiles(job);
          this.emit(this.snapshot(job));
        }
      }, cleanupDelayMs);
    }

    this.emit(this.snapshot(job));
  }

  private async resolveNestedDirHandle(
    root: FileSystemDirectoryHandleLike,
    relativePath: string,
  ): Promise<FileSystemFileHandleLike> {
    const parts = relativePath.split('/').filter(Boolean);
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i], { create: true });
    }
    return dir.getFileHandle(parts[parts.length - 1], { create: true });
  }

  private async cleanupJobFiles(job: IncomingTransferJob): Promise<void> {
    try {
      await job.activeWritable?.abort?.();
    } catch {
      // ignore
    }
    if (job.opfsZipKey) {
      await this.diskWorker.call({ op: 'abortAndDelete', key: job.opfsZipKey }).catch(() => undefined);
    }
    for (let i = 0; i < job.files.length; i++) {
      await this.diskWorker
        .call({ op: 'abortAndDelete', key: `${job.opfsKeyPrefix}__${i}` })
        .catch(() => undefined);
    }
  }

  private snapshot(job: IncomingTransferJob): TransferProgressSnapshot {
    const title = formatTransferTitle(job.isFolder, job.rootName, job.files);

    const currentProgress = Math.max(job.contiguousFlushedBytes, job.bytesReceivedForCurrentFile);

    return {
      transferId: job.transferId,
      direction: 'receive',
      peerId: job.transport.peerId,
      transportMode: job.transportMode,
      canPause: job.sinkKind !== 'relay-native',
      isFolder: job.isFolder,
      title,
      files: job.files,
      currentFileIndex: job.currentFileIndex,
      bytesTransferred: Math.min(job.totalBytes, job.completedPriorBytes + currentProgress),
      totalBytes: job.totalBytes,
      speedBps: job.speedBps,
      etaSeconds: job.etaSeconds,
      status: job.status,
      verifiedCount: job.verifiedCount,
      errorMessage: job.errorMessage,
      sinkSummary: job.sinkSummary,
      downloadFile: job.downloadFile,
      downloadFilename: job.downloadFilename,
      previewUrl: job.previewUrl,
      completedAt: job.completedAt,
      cleanupHandle:
        job.sinkKind === 'opfs-file' || job.sinkKind === 'opfs-zip'
          ? () => this.cleanupJobFiles(job)
          : undefined,
    };
  }

  private emit(snap: TransferProgressSnapshot): void {
    for (const fn of this.listeners) fn(snap);
  }
}
