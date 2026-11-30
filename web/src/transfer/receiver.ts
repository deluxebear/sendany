import {
  decodeFileChunkFrame,
  type ControlMessage,
  type DecodedChunkFrame,
  type OfferFileMeta,
  type TransferProgressSnapshot,
} from './protocol';
import {
  TRANSFER_BLOCK_SIZE,
  finalizeBlockTreeHash,
  sha256Block,
} from './sha256';
import type { PeerTransport } from './sender';

type DiskSinkKind = 'fsa-file' | 'fsa-dir' | 'opfs-file' | 'opfs-zip' | 'blob';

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
  bytesReceivedForCurrentFile: number;
  completedPriorBytes: number;
  verifiedCount: number;
  speedBps: number;
  etaSeconds: number | null;
  lastSpeedTickAt: number;
  lastSpeedBytes: number;
  pendingChain: Promise<void>;
  pendingFileDoneByIndex: Map<number, string>;
  pendingFutureFileChunks: Map<number, ArrayBuffer[]>;
  errorMessage?: string;
  sinkSummary?: string;
  downloadFile?: File;
  downloadFilename?: string;
}

const BLOCK_SIZE = TRANSFER_BLOCK_SIZE; // 2 MiB
const ACK_INTERVAL_BYTES = 4 * 1024 * 1024; // 4 MiB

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

export function triggerBrowserDownload(file: Blob, filename: string): void {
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

  getJob(transferId: string): TransferProgressSnapshot | undefined {
    const job = this.jobs.get(transferId);
    return job ? this.snapshot(job) : undefined;
  }

  async acceptOffer(transferId: string): Promise<void> {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'waiting_accept') return;

    const w = window as unknown as {
      showSaveFilePicker?: (opts: Record<string, unknown>) => Promise<FileSystemFileHandleLike>;
      showDirectoryPicker?: (opts: Record<string, unknown>) => Promise<FileSystemDirectoryHandleLike>;
    };

    try {
      if (!job.isFolder && job.files.length === 1 && typeof w.showSaveFilePicker === 'function') {
        const handle = await w.showSaveFilePicker({ suggestedName: job.files[0].name });
        job.sinkKind = 'fsa-file';
        job.fsaSingleFileHandle = handle;
      } else if (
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
    job.lastSpeedTickAt = performance.now();
    job.lastSpeedBytes = 0;

    job.transport.sendControl({
      type: 'accept',
      transferId,
      startFileIndex: 0,
      startOffset: 0,
    });
    this.emit(this.snapshot(job));
  }

  rejectOffer(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job) return;
    job.status = 'rejected';
    job.transport.sendControl({ type: 'reject', transferId });
    this.emit(this.snapshot(job));
  }

  pause(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'transferring') return;
    job.status = 'paused';
    job.speedBps = 0;
    job.transport.sendControl({ type: 'pause', transferId });
    this.emit(this.snapshot(job));
  }

  resume(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'paused') return;
    this.chainJob(job, async () => {
      job.inProgressBlocks.clear();
      job.completedSeqBlocks.clear();
      job.bytesReceivedForCurrentFile = job.contiguousFlushedBytes;
      job.status = 'transferring';
      job.lastSpeedTickAt = performance.now();
      job.lastSpeedBytes = job.completedPriorBytes + job.contiguousFlushedBytes;
      job.transport.sendControl({
        type: 'resume',
        transferId,
        fileIndex: job.currentFileIndex,
        offset: job.contiguousFlushedBytes,
      });
      this.emit(this.snapshot(job));
    });
  }

  cancel(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status === 'completed' || job.status === 'cancelled') return;
    job.status = 'cancelled';
    job.speedBps = 0;
    job.transport.sendControl({ type: 'cancel', transferId });
    this.chainJob(job, () => this.cleanupJobFiles(job));
    this.emit(this.snapshot(job));
  }

  private chainJob(job: IncomingTransferJob, fn: () => Promise<void>): void {
    job.pendingChain = job.pendingChain.then(fn).catch((err) => {
      job.status = 'error';
      job.speedBps = 0;
      job.errorMessage = err instanceof Error ? err.message : String(err);
      this.emit(this.snapshot(job));
    });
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

    const now = performance.now();
    if (now - job.lastSpeedTickAt >= 200) {
      const totalRecv = Math.min(job.totalBytes, job.completedPriorBytes + job.bytesReceivedForCurrentFile);
      const dt = (now - job.lastSpeedTickAt) / 1000;
      const instBps = dt > 0 ? (totalRecv - job.lastSpeedBytes) / dt : 0;
      job.speedBps = job.speedBps === 0 ? instBps : job.speedBps * 0.6 + instBps * 0.4;
      const remaining = Math.max(0, job.totalBytes - totalRecv);
      job.etaSeconds = job.speedBps > 0 ? remaining / job.speedBps : null;
      job.lastSpeedTickAt = now;
      job.lastSpeedBytes = totalRecv;
      this.emit(this.snapshot(job));
    }

    if (block.receivedLen < block.expectedLen) {
      return;
    }

    // Complete 2 MiB block reassembled! Kick off hardware SHA-256 immediately and coalesce disk write.
    job.inProgressBlocks.delete(blockIndex);
    const completedData = block.data;
    const hashPromise = sha256Block(completedData);

    this.chainJob(job, async () => {
      if (job.status !== 'transferring' && job.status !== 'paused') return;
      if (frame.fileIndex !== job.currentFileIndex) return;
      if (job.flushedBlocks.has(blockIndex)) return;

      // Capture digest BEFORE transferring buffer ownership to Web Worker
      const digest = await hashPromise;
      job.blockDigests.set(blockIndex, digest);

      if (job.sinkKind === 'fsa-file' || job.sinkKind === 'fsa-dir') {
        if (!job.activeWritable) return;
        await job.activeWritable.write({
          type: 'write',
          position: blockStart,
          data: completedData,
        });
        job.flushedBlocks.add(blockIndex);
        this.advanceContiguousProgress(job, fileMeta);
      } else if (job.sinkKind === 'opfs-file') {
        const key = `${job.opfsKeyPrefix}__${frame.fileIndex}`;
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
        job.lastAckedOffset = job.contiguousFlushedBytes;
        job.transport.sendControl({
          type: 'ack',
          transferId: job.transferId,
          fileIndex: job.currentFileIndex,
          ackOffset: job.contiguousFlushedBytes,
        });
      }

      const pendingSha = job.pendingFileDoneByIndex.get(job.currentFileIndex);
      if (pendingSha !== undefined && job.contiguousFlushedBytes >= fileMeta.size) {
        job.pendingFileDoneByIndex.delete(job.currentFileIndex);
        await this.finalizeCurrentFile(job, job.currentFileIndex, pendingSha);
      }
    });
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
          bytesReceivedForCurrentFile: 0,
          completedPriorBytes: 0,
          verifiedCount: 0,
          speedBps: 0,
          etaSeconds: null,
          lastSpeedTickAt: performance.now(),
          lastSpeedBytes: 0,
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
        this.chainJob(job, async () => {
          if (job.status === 'transferring') {
            job.status = 'paused';
            job.speedBps = 0;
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
            job.status = 'transferring';
            job.lastSpeedTickAt = performance.now();
            job.lastSpeedBytes = job.completedPriorBytes + job.contiguousFlushedBytes;
            this.emit(this.snapshot(job));
          }
        });
        break;
      }

      case 'cancel': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        job.status = 'cancelled';
        job.speedBps = 0;
        this.chainJob(job, () => this.cleanupJobFiles(job));
        this.emit(this.snapshot(job));
        break;
      }

      case 'file_done': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        this.chainJob(job, async () => {
          const expectedFile = job.files[msg.fileIndex];
          if (
            msg.fileIndex > job.currentFileIndex ||
            (msg.fileIndex === job.currentFileIndex &&
              expectedFile &&
              job.contiguousFlushedBytes < expectedFile.size)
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
        this.chainJob(job, async () => {
          const canResume =
            job.sinkKind !== 'opfs-zip' &&
            job.sinkKind !== 'blob' &&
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

          if (canResume) {
            job.inProgressBlocks.clear();
            job.completedSeqBlocks.clear();
            job.bytesReceivedForCurrentFile = job.contiguousFlushedBytes;
            job.status = 'transferring';
            job.errorMessage = undefined;
            this.emit(this.snapshot(job));
          }
          transport.sendControl({
            type: 'resume_state',
            transferId: job.transferId,
            canResume,
            fileIndex: job.currentFileIndex,
            offset: job.contiguousFlushedBytes,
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
        job.speedBps = 0;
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

    const numBlocks = fileMeta.size === 0 ? 0 : Math.ceil(fileMeta.size / BLOCK_SIZE);
    const orderedDigests: Uint8Array[] = [];
    for (let b = 0; b < numBlocks; b++) {
      const d = job.blockDigests.get(b);
      if (!d) {
        job.status = 'error';
        job.speedBps = 0;
        job.errorMessage = `${fileMeta.name} 缺少分块校验数据 (#${b})`;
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
      job.errorMessage = `${fileMeta.name} 完整性校验失败，文件可能已损坏`;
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
    job.nextContiguousBlock = 0;
    job.contiguousFlushedBytes = 0;
    job.lastAckedOffset = 0;
    job.bytesReceivedForCurrentFile = 0;

    if (job.currentFileIndex < job.files.length) {
      await this.openFileAtIndex(job, job.currentFileIndex, true);

      // Drain any chunks for this file that arrived while the previous file was finalizing
      const queued = job.pendingFutureFileChunks.get(job.currentFileIndex);
      if (queued && queued.length > 0) {
        job.pendingFutureFileChunks.delete(job.currentFileIndex);
        for (const buf of queued) {
          this.processChunkForCurrentFile(job, decodeFileChunkFrame(buf));
        }
      }

      const nextSha = job.pendingFileDoneByIndex.get(job.currentFileIndex);
      const nextFile = job.files[job.currentFileIndex];
      if (nextSha !== undefined && nextFile && nextFile.size === 0) {
        job.pendingFileDoneByIndex.delete(job.currentFileIndex);
        await this.finalizeCurrentFile(job, job.currentFileIndex, nextSha);
        return;
      }
      this.emit(this.snapshot(job));
      return;
    }

    if (job.sinkKind === 'fsa-dir') {
      job.sinkSummary = '已写入所选文件夹';
    } else if (job.sinkKind === 'fsa-file') {
      job.sinkSummary = '已保存至所选文件';
    } else if (job.sinkKind === 'opfs-zip' && job.opfsZipKey) {
      const res = await this.diskWorker.call<{ file: File }>({
        op: 'zipFinalize',
        key: job.opfsZipKey,
      });
      job.downloadFile = res.file;
      job.sinkSummary = '已打包为 ZIP 下载';
      triggerBrowserDownload(res.file, job.downloadFilename || 'SendAny-Files.zip');
    } else if (job.sinkKind === 'opfs-file' && job.downloadFile) {
      job.sinkSummary = '已完成下载';
      triggerBrowserDownload(job.downloadFile, job.downloadFilename || fileMeta.name);
    } else if (job.sinkKind === 'blob' && job.completedBlobs) {
      job.sinkSummary = '已完成下载';
      for (const entry of job.completedBlobs) {
        triggerBrowserDownload(entry.blob, entry.file.name);
      }
    }

    job.status = 'completed';
    job.speedBps = 0;
    job.etaSeconds = 0;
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
    const title =
      job.isFolder && job.rootName
        ? `${job.rootName}（${job.files.length} 个文件）`
        : job.files.length === 1
          ? job.files[0].name
          : `${job.files[0].name} 等 ${job.files.length} 个文件`;

    const currentProgress = Math.max(job.contiguousFlushedBytes, job.bytesReceivedForCurrentFile);

    return {
      transferId: job.transferId,
      direction: 'receive',
      peerId: job.transport.peerId,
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
