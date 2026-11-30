import type { OutgoingFileItem } from './folder-reader';
import {
  CHUNK_HEADER_BYTES,
  encodeFileChunkFrame,
  makeTransferTag,
  type ControlMessage,
  type TransferProgressSnapshot,
} from './protocol';
import {
  TRANSFER_BLOCK_SIZE,
  computeBlobBlockDigests,
  finalizeBlockTreeHash,
  sha256Block,
} from './sha256';

export interface PeerTransport {
  peerId: string;
  sendControl(msg: ControlMessage): void;
  getFileChannels(): RTCDataChannel[];
  getMaxMessageSize(): number;
}

interface OutgoingTransferJob {
  transferId: string;
  transferTag: number;
  transport: PeerTransport;
  isFolder: boolean;
  rootName?: string;
  items: OutgoingFileItem[];
  totalBytes: number;
  status: TransferProgressSnapshot['status'];
  currentFileIndex: number;
  currentOffset: number;
  completedPriorBytes: number;
  ackOffsetByFile: Map<number, number>;
  verifiedCount: number;
  speedBps: number;
  etaSeconds: number | null;
  errorMessage?: string;
  wakeSignal: (() => void) | null;
  loopRunning: boolean;
  restartLoopNeeded: boolean;
  startTimestamp: number;
  lastSpeedTickAt: number;
  lastSpeedBytes: number;
}

const BLOCK_SIZE = TRANSFER_BLOCK_SIZE; // 2 MiB
const PER_CHANNEL_HIGH_WATER = 4 * 1024 * 1024;
const PER_CHANNEL_LOW_WATER = 1 * 1024 * 1024;
const MAX_IN_FLIGHT_UNACKED_BYTES = 24 * 1024 * 1024;

export class TransferSender {
  private readonly jobs = new Map<string, OutgoingTransferJob>();
  private readonly listeners = new Set<(snap: TransferProgressSnapshot) => void>();

  onUpdate(fn: (snap: TransferProgressSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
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

  startBatch(
    transport: PeerTransport,
    items: OutgoingFileItem[],
    isFolder: boolean,
    rootName?: string,
  ): TransferProgressSnapshot {
    const transferId = crypto.randomUUID();
    const transferTag = makeTransferTag(transferId);
    const totalBytes = items.reduce((acc, item) => acc + item.size, 0);

    const job: OutgoingTransferJob = {
      transferId,
      transferTag,
      transport,
      isFolder,
      rootName,
      items,
      totalBytes,
      status: 'waiting_accept',
      currentFileIndex: 0,
      currentOffset: 0,
      completedPriorBytes: 0,
      ackOffsetByFile: new Map(),
      verifiedCount: 0,
      speedBps: 0,
      etaSeconds: null,
      wakeSignal: null,
      loopRunning: false,
      restartLoopNeeded: false,
      startTimestamp: performance.now(),
      lastSpeedTickAt: performance.now(),
      lastSpeedBytes: 0,
    };

    this.jobs.set(transferId, job);

    transport.sendControl({
      type: 'offer',
      transferId,
      transferTag,
      isFolder,
      rootName,
      totalBytes,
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

  pause(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job) return;
    if (job.status === 'transferring' || job.status === 'waiting_accept') {
      job.status = 'paused';
      // Align offset back to block boundary so resume always re-reads clean full blocks
      job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
      job.speedBps = 0;
      job.transport.sendControl({ type: 'pause', transferId });
      job.wakeSignal?.();
      this.emit(this.snapshot(job));
    }
  }

  resume(transferId: string): void {
    const job = this.jobs.get(transferId);
    if (!job || job.status !== 'paused') return;
    job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
    job.status = 'transferring';
    job.lastSpeedTickAt = performance.now();
    job.lastSpeedBytes = this.totalTransferredBytes(job);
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
    job.speedBps = 0;
    job.transport.sendControl({ type: 'cancel', transferId });
    job.wakeSignal?.();
    this.emit(this.snapshot(job));
  }

  handleControl(msg: ControlMessage): void {
    switch (msg.type) {
      case 'accept': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        job.currentFileIndex = Math.max(0, msg.startFileIndex);
        job.currentOffset = Math.max(0, msg.startOffset);
        job.completedPriorBytes = this.sumSizesBefore(job, job.currentFileIndex);
        job.ackOffsetByFile.set(job.currentFileIndex, job.currentOffset);
        job.status = 'transferring';
        job.lastSpeedTickAt = performance.now();
        job.lastSpeedBytes = this.totalTransferredBytes(job);
        this.emit(this.snapshot(job));
        void this.runSendLoop(job);
        break;
      }
      case 'reject': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        job.status = 'rejected';
        job.speedBps = 0;
        job.wakeSignal?.();
        this.emit(this.snapshot(job));
        break;
      }
      case 'ack': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        const prev = job.ackOffsetByFile.get(msg.fileIndex) ?? 0;
        if (msg.ackOffset > prev) {
          job.ackOffsetByFile.set(msg.fileIndex, msg.ackOffset);
          job.wakeSignal?.();
        }
        break;
      }
      case 'pause': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (job.status === 'transferring') {
          job.status = 'paused';
          job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
          job.speedBps = 0;
          job.wakeSignal?.();
          this.emit(this.snapshot(job));
        }
        break;
      }
      case 'resume': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (job.status === 'paused' || job.status === 'error') {
          job.currentFileIndex = Math.max(0, msg.fileIndex);
          job.currentOffset = Math.floor(Math.max(0, msg.offset) / BLOCK_SIZE) * BLOCK_SIZE;
          job.completedPriorBytes = this.sumSizesBefore(job, job.currentFileIndex);
          job.ackOffsetByFile.set(job.currentFileIndex, job.currentOffset);
          job.status = 'transferring';
          job.errorMessage = undefined;
          job.lastSpeedTickAt = performance.now();
          job.lastSpeedBytes = this.totalTransferredBytes(job);
          this.emit(this.snapshot(job));
          void this.runSendLoop(job);
        }
        break;
      }
      case 'cancel': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        job.status = 'cancelled';
        job.speedBps = 0;
        job.wakeSignal?.();
        this.emit(this.snapshot(job));
        break;
      }
      case 'file_verified': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (!msg.ok) {
          job.status = 'error';
          job.errorMessage = `文件校验不一致（#${msg.fileIndex + 1}）`;
          job.wakeSignal?.();
          this.emit(this.snapshot(job));
          return;
        }
        job.verifiedCount = Math.max(job.verifiedCount, msg.fileIndex + 1);
        job.wakeSignal?.();
        if (job.verifiedCount >= job.items.length) {
          job.status = 'completed';
          job.speedBps = 0;
          job.etaSeconds = 0;
        }
        this.emit(this.snapshot(job));
        break;
      }
      case 'resume_state': {
        const job = this.jobs.get(msg.transferId);
        if (!job) return;
        if (msg.canResume && (job.status === 'paused' || job.status === 'transferring' || job.status === 'error')) {
          job.currentFileIndex = Math.max(0, msg.fileIndex);
          job.currentOffset = Math.floor(Math.max(0, msg.offset) / BLOCK_SIZE) * BLOCK_SIZE;
          job.completedPriorBytes = this.sumSizesBefore(job, job.currentFileIndex);
          job.ackOffsetByFile.set(job.currentFileIndex, job.currentOffset);
          job.status = 'transferring';
          job.errorMessage = undefined;
          this.emit(this.snapshot(job));
          void this.runSendLoop(job);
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
        job.currentOffset = Math.floor(job.currentOffset / BLOCK_SIZE) * BLOCK_SIZE;
        job.speedBps = 0;
        job.wakeSignal?.();
        this.emit(this.snapshot(job));
      }
    }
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
            this.emit(this.snapshot(job));
            return;
          }

          const chunkSize = Math.max(
            16384,
            Math.min(240 * 1024, job.transport.getMaxMessageSize() - CHUNK_HEADER_BYTES - 1024),
          );

          // Align start offset to block boundary and compute prefix block digests if resuming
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

            // Prefetch next 2 MiB block while sending this block
            const nextStart = blockEnd;
            nextBlockPromise =
              nextStart < item.size
                ? item.file.slice(nextStart, Math.min(nextStart + BLOCK_SIZE, item.size)).arrayBuffer()
                : null;

            const blockBytes = new Uint8Array(blockBuf);
            // Kick off hardware-accelerated SHA-256 on native thread in parallel with sending
            hashPromises.push(sha256Block(blockBytes));

            // Select the parallel file channel with the lightest queue for this block
            let selectedChannel: RTCDataChannel | null = null;
            while (job.status === 'transferring') {
              const liveChannels = job.transport.getFileChannels();
              if (liveChannels.length === 0) {
                job.status = 'paused';
                job.currentOffset = blockStart;
                job.speedBps = 0;
                this.emit(this.snapshot(job));
                return;
              }
              const candidate = this.pickBestChannel(liveChannels);
              const acked = job.ackOffsetByFile.get(job.currentFileIndex) ?? 0;
              if (
                candidate &&
                candidate.bufferedAmount <= PER_CHANNEL_HIGH_WATER &&
                blockStart - acked < MAX_IN_FLIGHT_UNACKED_BYTES
              ) {
                selectedChannel = candidate;
                break;
              }
              await this.waitForAnyChannelDrain(job, liveChannels);
            }

            if (job.status !== 'transferring' || !selectedChannel) {
              job.currentOffset = blockStart;
              break;
            }

            // Stream all chunks of this 2 MiB block onto selectedChannel without crossing block boundaries
            let pos = blockStart;
            while (job.status === 'transferring' && pos < blockEnd) {
              if (selectedChannel.readyState !== 'open') {
                job.status = 'paused';
                job.currentOffset = blockStart;
                job.speedBps = 0;
                this.emit(this.snapshot(job));
                return;
              }

              if (selectedChannel.bufferedAmount > PER_CHANNEL_HIGH_WATER * 1.5) {
                await this.waitForAnyChannelDrain(job, [selectedChannel]);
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
              selectedChannel.send(frame);
              pos = end;
              job.currentOffset = pos;
            }

            if (job.status !== 'transferring') {
              job.currentOffset = blockStart;
              break;
            }

            const now = performance.now();
            if (now - job.lastSpeedTickAt >= 200) {
              const totalSent = this.totalTransferredBytes(job);
              const dt = (now - job.lastSpeedTickAt) / 1000;
              const instBps = dt > 0 ? (totalSent - job.lastSpeedBytes) / dt : 0;
              job.speedBps = job.speedBps === 0 ? instBps : job.speedBps * 0.6 + instBps * 0.4;
              const remaining = Math.max(0, job.totalBytes - totalSent);
              job.etaSeconds = job.speedBps > 0 ? remaining / job.speedBps : null;
              job.lastSpeedTickAt = now;
              job.lastSpeedBytes = totalSent;
              this.emit(this.snapshot(job));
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
          this.emit(this.snapshot(job));
        }
      } while (job.restartLoopNeeded && job.status === 'transferring');
    } catch (err) {
      job.status = 'error';
      job.speedBps = 0;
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
      const timer = setTimeout(done, 80);
    });
  }

  private snapshot(job: OutgoingTransferJob): TransferProgressSnapshot {
    const title =
      job.isFolder && job.rootName
        ? `${job.rootName}（${job.items.length} 个文件）`
        : job.items.length === 1
          ? job.items[0].name
          : `${job.items[0].name} 等 ${job.items.length} 个文件`;

    return {
      transferId: job.transferId,
      direction: 'send',
      peerId: job.transport.peerId,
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
      bytesTransferred: Math.min(job.totalBytes, this.totalTransferredBytes(job)),
      totalBytes: job.totalBytes,
      speedBps: job.speedBps,
      etaSeconds: job.etaSeconds,
      status: job.status,
      verifiedCount: job.verifiedCount,
      errorMessage: job.errorMessage,
    };
  }

  private emit(snap: TransferProgressSnapshot): void {
    for (const fn of this.listeners) fn(snap);
  }
}
