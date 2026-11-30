/// <reference lib="webworker" />

import { IncrementalSha256 } from './sha256';
import { StreamingStoreZipWriter } from './store-zip';

type WorkerCommand =
  | {
      id: number;
      op: 'openFile';
      key: string;
      filename: string;
      truncate: boolean;
    }
  | {
      id: number;
      op: 'writeChunk';
      key: string;
      offset: number;
      bytes: ArrayBuffer;
      hashData: boolean;
    }
  | {
      id: number;
      op: 'rehashPrefix';
      key: string;
      endOffset: number;
    }
  | {
      id: number;
      op: 'readRange';
      key: string;
      offset: number;
      length: number;
    }
  | {
      id: number;
      op: 'finalizeFile';
      key: string;
      skipSha256?: boolean;
    }
  | {
      id: number;
      op: 'getFile';
      key: string;
    }
  | {
      id: number;
      op: 'abortAndDelete';
      key: string;
    }
  | {
      id: number;
      op: 'openZip';
      key: string;
      filename: string;
    }
  | {
      id: number;
      op: 'zipBeginEntry';
      key: string;
      relativePath: string;
      expectedSize: number;
    }
  | {
      id: number;
      op: 'zipWriteChunk';
      key: string;
      bytes: ArrayBuffer;
      skipSha256?: boolean;
    }
  | {
      id: number;
      op: 'zipEndEntry';
      key: string;
      skipSha256?: boolean;
    }
  | {
      id: number;
      op: 'zipFinalize';
      key: string;
    };

interface SyncAccessLike {
  getSize(): number;
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

interface WritableLike {
  write(data: { type: 'write'; position: number; data: Uint8Array } | Uint8Array): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
}

interface ActiveFileSession {
  dir: FileSystemDirectoryHandle;
  safeName: string;
  fileHandle: FileSystemFileHandle;
  syncHandle?: SyncAccessLike;
  writable?: WritableLike;
  hasher: IncrementalSha256;
  zipWriter?: StreamingStoreZipWriter;
  entryHasher?: IncrementalSha256;
}

const sessions = new Map<string, ActiveFileSession>();

async function getStagingDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('sendany-staging', { create: true });
}

function makeSafeOpfsName(key: string, filename: string): string {
  const cleaned = filename.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 80) || 'file';
  const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  return `${safeKey}__${cleaned}`;
}

async function openHandle(
  fileHandle: FileSystemFileHandle,
  truncate: boolean,
): Promise<{ syncHandle?: SyncAccessLike; writable?: WritableLike; existingSize: number }> {
  const maybeSync = (
    fileHandle as FileSystemFileHandle & {
      createSyncAccessHandle?: () => Promise<SyncAccessLike>;
    }
  ).createSyncAccessHandle;

  if (typeof maybeSync === 'function') {
    const syncHandle = await maybeSync.call(fileHandle);
    if (truncate) {
      syncHandle.truncate(0);
    }
    return { syncHandle, existingSize: syncHandle.getSize() };
  }

  const writable = (await fileHandle.createWritable({ keepExistingData: !truncate })) as unknown as WritableLike;
  const file = await fileHandle.getFile();
  if (truncate) {
    await writable.truncate(0);
  }
  return { writable, existingSize: truncate ? 0 : file.size };
}

async function handleCommand(cmd: WorkerCommand): Promise<unknown> {
  switch (cmd.op) {
    case 'openFile': {
      const dir = await getStagingDir();
      const safeName = makeSafeOpfsName(cmd.key, cmd.filename);
      const fileHandle = await dir.getFileHandle(safeName, { create: true });
      const { syncHandle, writable, existingSize } = await openHandle(fileHandle, cmd.truncate);
      sessions.set(cmd.key, {
        dir,
        safeName,
        fileHandle,
        syncHandle,
        writable,
        hasher: new IncrementalSha256(),
      });
      return { existingSize };
    }

    case 'writeChunk': {
      const session = sessions.get(cmd.key);
      if (!session) throw new Error(`No open OPFS session for ${cmd.key}`);
      const view = new Uint8Array(cmd.bytes);
      if (session.syncHandle) {
        session.syncHandle.write(view, { at: cmd.offset });
      } else if (session.writable) {
        await session.writable.write({ type: 'write', position: cmd.offset, data: view });
      }
      if (cmd.hashData) {
        session.hasher.update(view);
      }
      return { written: view.byteLength };
    }

    case 'rehashPrefix': {
      const session = sessions.get(cmd.key);
      if (!session) throw new Error(`No open OPFS session for ${cmd.key}`);
      session.hasher = new IncrementalSha256();
      const target = cmd.endOffset;
      if (target <= 0) return { rehashed: 0 };

      const chunkSize = 1024 * 1024;
      if (session.syncHandle) {
        const buf = new Uint8Array(Math.min(chunkSize, target));
        let pos = 0;
        while (pos < target) {
          const toRead = Math.min(buf.byteLength, target - pos);
          const slice = toRead === buf.byteLength ? buf : buf.subarray(0, toRead);
          const read = session.syncHandle.read(slice, { at: pos });
          if (read <= 0) break;
          session.hasher.update(slice.subarray(0, read));
          pos += read;
        }
        return { rehashed: pos };
      }

      const file = await session.fileHandle.getFile();
      let pos = 0;
      while (pos < target) {
        const next = Math.min(pos + chunkSize, target);
        const bytes = new Uint8Array(await file.slice(pos, next).arrayBuffer());
        session.hasher.update(bytes);
        pos = next;
      }
      return { rehashed: pos };
    }

    case 'readRange': {
      const session = sessions.get(cmd.key);
      if (!session) throw new Error(`No open OPFS session for ${cmd.key}`);
      const buf = new Uint8Array(cmd.length);
      if (session.syncHandle) {
        const read = session.syncHandle.read(buf, { at: cmd.offset });
        const out = read === cmd.length ? buf : buf.subarray(0, read);
        return { bytes: out.slice().buffer };
      }
      const file = await session.fileHandle.getFile();
      const ab = await file.slice(cmd.offset, cmd.offset + cmd.length).arrayBuffer();
      return { bytes: ab };
    }

    case 'finalizeFile': {
      const session = sessions.get(cmd.key);
      if (!session) throw new Error(`No open OPFS session for ${cmd.key}`);
      if (session.syncHandle) {
        session.syncHandle.flush();
        session.syncHandle.close();
        session.syncHandle = undefined;
      } else if (session.writable) {
        await session.writable.close();
        session.writable = undefined;
      }
      const sha256 = cmd.skipSha256 ? '' : session.hasher.digestHex();
      const file = await session.fileHandle.getFile();
      return { sha256, file, size: file.size };
    }

    case 'getFile': {
      const session = sessions.get(cmd.key);
      if (!session) throw new Error(`No OPFS session for ${cmd.key}`);
      const file = await session.fileHandle.getFile();
      return { file };
    }

    case 'abortAndDelete': {
      const session = sessions.get(cmd.key);
      if (session) {
        try {
          session.syncHandle?.close();
        } catch {
          // ignore
        }
        try {
          await session.writable?.close();
        } catch {
          // ignore
        }
        try {
          await session.dir.removeEntry(session.safeName);
        } catch {
          // ignore
        }
        sessions.delete(cmd.key);
      }
      return { deleted: true };
    }

    case 'openZip': {
      const dir = await getStagingDir();
      const safeName = makeSafeOpfsName(cmd.key, cmd.filename);
      const fileHandle = await dir.getFileHandle(safeName, { create: true });
      const { syncHandle, writable } = await openHandle(fileHandle, true);

      const zipWriter = new StreamingStoreZipWriter(async (offset, data) => {
        if (syncHandle) {
          syncHandle.write(data, { at: offset });
        } else if (writable) {
          await writable.write({ type: 'write', position: offset, data });
        }
      });

      sessions.set(cmd.key, {
        dir,
        safeName,
        fileHandle,
        syncHandle,
        writable,
        hasher: new IncrementalSha256(),
        zipWriter,
      });
      return { ok: true };
    }

    case 'zipBeginEntry': {
      const session = sessions.get(cmd.key);
      if (!session?.zipWriter) throw new Error(`No open ZIP session for ${cmd.key}`);
      session.entryHasher = new IncrementalSha256();
      await session.zipWriter.beginEntry(cmd.relativePath, cmd.expectedSize);
      return { ok: true };
    }

    case 'zipWriteChunk': {
      const session = sessions.get(cmd.key);
      if (!session?.zipWriter) throw new Error(`No open ZIP session for ${cmd.key}`);
      const view = new Uint8Array(cmd.bytes);
      await session.zipWriter.writeChunk(view);
      if (!cmd.skipSha256) {
        session.entryHasher?.update(view);
      }
      return { written: view.byteLength };
    }

    case 'zipEndEntry': {
      const session = sessions.get(cmd.key);
      if (!session?.zipWriter || !session.entryHasher) {
        throw new Error(`No active ZIP entry for ${cmd.key}`);
      }
      await session.zipWriter.endEntry();
      const sha256 = cmd.skipSha256 ? '' : session.entryHasher.digestHex();
      session.entryHasher = undefined;
      return { sha256 };
    }

    case 'zipFinalize': {
      const session = sessions.get(cmd.key);
      if (!session?.zipWriter) throw new Error(`No open ZIP session for ${cmd.key}`);
      await session.zipWriter.finalize();
      if (session.syncHandle) {
        session.syncHandle.flush();
        session.syncHandle.close();
        session.syncHandle = undefined;
      } else if (session.writable) {
        await session.writable.close();
        session.writable = undefined;
      }
      const file = await session.fileHandle.getFile();
      return { file, size: file.size };
    }
  }
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data;
  try {
    const result = await handleCommand(cmd);
    self.postMessage({ id: cmd.id, ok: true, result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    self.postMessage({ id: cmd.id, ok: false, error: message });
  }
};
