import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArcadeStatsManager, getRankTitle, getSpeedGrade } from '../../ui/arcade-stats';
import { getDeviceTypeLabel } from '../../net/signaling';
import { formatTransferTitle, getLocale, setLocale } from '../../ui/i18n';
import {
  clearChatHistory,
  clearTransferHistory,
  getPeerStorageKey,
  loadChatDraft,
  loadChatHistory,
  loadTransferHistory,
  saveChatDraft,
  saveChatHistory,
  upsertTransferHistory,
} from '../../ui/chat-storage';
import { classifyFileType, isImageFile, renderFileTypeIconSvg } from '../../ui/icons';
import { IncrementalSha256, finalizeBlockTreeHash, sha256Block } from '../sha256';
import { StreamingStoreZipWriter } from '../store-zip';
import { sanitizeRelativePath, collectFromClipboardData, collectFromDataTransfer } from '../folder-reader';
import { isIosStandalonePwa, saveReceivedFile } from '../receiver';
import {
  ControlChunkAssembler,
  SlidingSpeedMeter,
  decodeFileChunkFrame,
  encodeFileChunkFrame,
  formatDuration,
  makeTransferTag,
  splitControlPayload,
  type ControlMessage,
} from '../protocol';

describe('IncrementalSha256', () => {
  it('matches NIST test vectors across single and multi-chunk updates', () => {
    const empty = new IncrementalSha256().digestHex();
    expect(empty).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

    const abc = new IncrementalSha256().update(new TextEncoder().encode('abc')).digestHex();
    expect(abc).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    const msg = new TextEncoder().encode(
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
    );
    const chunked = new IncrementalSha256();
    for (let i = 0; i < msg.length; i += 7) {
      chunked.update(msg.subarray(i, Math.min(i + 7, msg.length)));
    }
    expect(chunked.digestHex()).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('computes consistent block-tree hashes across empty, partial, and multi-block inputs', async () => {
    const emptyTree = await finalizeBlockTreeHash([]);
    expect(emptyTree).toBe(
      await finalizeBlockTreeHash([await sha256Block(new Uint8Array(0))]).then(() =>
        new IncrementalSha256().update(new Uint8Array(0)).digestHex(),
      ),
    );

    const part1 = new Uint8Array(1024).fill(0x41);
    const part2 = new Uint8Array(513).fill(0x42);
    const d1 = await sha256Block(part1);
    const d2 = await sha256Block(part2);
    const rootA = await finalizeBlockTreeHash([d1, d2]);
    const rootB = await finalizeBlockTreeHash([
      new IncrementalSha256().update(part1).digest(),
      new IncrementalSha256().update(part2).digest(),
    ]);
    expect(rootA).toBe(rootB);
    expect(rootA).toHaveLength(64);
  });
});

describe('sanitizeRelativePath', () => {
  it('normalizes safe relative paths and rejects traversal attacks', () => {
    expect(sanitizeRelativePath('/photos\\2026/img.png')).toBe('photos/2026/img.png');
    expect(sanitizeRelativePath('./docs/./readme.md')).toBe('docs/readme.md');
    expect(() => sanitizeRelativePath('../etc/passwd')).toThrow();
    expect(() => sanitizeRelativePath('foo/../../secret')).toThrow();
    expect(() => sanitizeRelativePath('///')).toThrow();
  });
});

describe('binary chunk framing', () => {
  it('round-trips tag, fileIndex, large >4GB offset, and payload', () => {
    const tag = makeTransferTag('transfer-abc-123');
    const offset = 5_000_000_123;
    const payload = new Uint8Array([1, 2, 3, 4, 255]);
    const buf = encodeFileChunkFrame(tag, 7, offset, payload);
    const decoded = decodeFileChunkFrame(buf);
    expect(decoded.transferTag).toBe(tag);
    expect(decoded.fileIndex).toBe(7);
    expect(decoded.offset).toBe(offset);
    expect(Array.from(decoded.payload)).toEqual([1, 2, 3, 4, 255]);
  });

  it('chunks and reassembles oversized >100KB folder offer control messages', () => {
    const files = Array.from({ length: 800 }, (_, i) => ({
      index: i,
      name: `asset-${i}.png`,
      relativePath: `my-folder/nested/dir-${i % 10}/asset-${i}.png`,
      size: 1024 * (i + 1),
      mime: 'image/png',
      fingerprint: `fp-${i}`,
    }));
    const offer: ControlMessage = {
      type: 'offer',
      transferId: 'tx-big-folder',
      transferTag: makeTransferTag('tx-big-folder'),
      isFolder: true,
      rootName: 'my-folder',
      totalBytes: 123456789,
      files,
    };

    const raw = JSON.stringify(offer);
    expect(raw.length).toBeGreaterThan(100_000);

    const frames = splitControlPayload(raw, () => 'chunk-id-1');
    expect(frames.length).toBeGreaterThan(2);

    const assembler = new ControlChunkAssembler();
    let reassembled: ControlMessage | null = null;
    for (const f of frames) {
      reassembled = assembler.push(f);
    }
    expect(reassembled).toEqual(offer);
  });
});

describe('StreamingStoreZipWriter', () => {
  it('produces a valid multi-file UTF-8 ZIP verified by Python zipfile', async () => {
    let buffer = new Uint8Array(0);
    const writer = new StreamingStoreZipWriter((offset, data) => {
      const needed = offset + data.byteLength;
      if (needed > buffer.byteLength) {
        const next = new Uint8Array(needed);
        next.set(buffer);
        buffer = next;
      }
      buffer.set(data, offset);
    });

    const f1 = new TextEncoder().encode('你好 SendAny 局域网直传!');
    const f2 = new Uint8Array(65537);
    for (let i = 0; i < f2.length; i++) f2[i] = i & 0xff;

    await writer.beginEntry('文件夹/问候.txt', f1.byteLength);
    await writer.writeChunk(f1);
    await writer.endEntry();

    await writer.beginEntry('文件夹/binary.bin', f2.byteLength);
    await writer.writeChunk(f2.subarray(0, 12345));
    await writer.writeChunk(f2.subarray(12345));
    await writer.endEntry();

    await writer.finalize();

    const dir = mkdtempSync(join(tmpdir(), 'sendany-zip-'));
    try {
      const zipPath = join(dir, 'test.zip');
      writeFileSync(zipPath, buffer);
      const output = execFileSync(
        'python3',
        [
          '-c',
          `import zipfile, sys; z = zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print('|'.join(z.namelist())); print(z.read('文件夹/问候.txt').decode('utf-8'))`,
          zipPath,
        ],
        { encoding: 'utf8' },
      );
      expect(output).toContain('文件夹/问候.txt|文件夹/binary.bin');
      expect(output).toContain('你好 SendAny 局域网直传!');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('collectFromClipboardData', () => {
  it('renames generic clipboard images cleanly, preserves real filenames, and avoids items+files duplicates', () => {
    const img1 = new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' });
    const img2 = new File([new Uint8Array([4, 5])], 'image.png', { type: 'image/png' });
    const doc = new File([new Uint8Array([6, 7, 8, 9])], 'report-2026.pdf', {
      type: 'application/pdf',
    });

    const mockClipboard = {
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => img1 },
        { kind: 'file', getAsFile: () => img2 },
        { kind: 'file', getAsFile: () => doc },
      ],
      files: [img1, img2, doc],
    } as unknown as DataTransfer;

    const result = collectFromClipboardData(mockClipboard);
    expect(result.isFolder).toBe(false);
    expect(result.files).toHaveLength(3);
    expect(result.files[0].name).toMatch(/^pasted-image-\d{8}-\d{6}\.png$/);
    expect(result.files[1].name).toMatch(/^pasted-image-\d{8}-\d{6}-2\.png$/);
    expect(result.files[2].name).toBe('report-2026.pdf');

    const textOnly = {
      items: [{ kind: 'string', getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer;
    expect(collectFromClipboardData(textOnly).files).toHaveLength(0);
    expect(collectFromClipboardData(null).files).toHaveLength(0);
  });

  it('preserves all files when clipboardData.files has more entries than clipboardData.items', () => {
    const f1 = new File([new Uint8Array([1])], 'a.txt', { type: 'text/plain' });
    const f2 = new File([new Uint8Array([2])], 'b.txt', { type: 'text/plain' });
    const f3 = new File([new Uint8Array([3])], 'c.txt', { type: 'text/plain' });

    const mockClipboard = {
      items: [{ kind: 'file', getAsFile: () => f1 }],
      files: [f1, f2, f3],
    } as unknown as DataTransfer;

    const result = collectFromClipboardData(mockClipboard);
    expect(result.isFolder).toBe(false);
    expect(result.files.map((x) => x.name)).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });
});

describe('collectFromDataTransfer', () => {
  it('falls back to dataTransfer.files when webkitGetAsEntry yields fewer non-directory entries', async () => {
    const f1 = new File([new Uint8Array([10])], 'one.png', { type: 'image/png' });
    const f2 = new File([new Uint8Array([20])], 'two.pdf', { type: 'application/pdf' });
    const f3 = new File([new Uint8Array([30])], 'three.zip', { type: 'application/zip' });

    const mockDt = {
      items: [
        {
          kind: 'file',
          webkitGetAsEntry: () => ({
            isFile: true,
            isDirectory: false,
            name: 'one.png',
            file: (cb: (f: File) => void) => cb(f1),
          }),
        },
      ],
      files: [f1, f2, f3],
    } as unknown as DataTransfer;

    const result = await collectFromDataTransfer(mockDt);
    expect(result.isFolder).toBe(false);
    expect(result.files.map((x) => x.name)).toEqual(['one.png', 'two.pdf', 'three.zip']);
  });
});

describe('SlidingSpeedMeter', () => {
  it('computes accurate sliding-window throughput and handles resets', () => {
    const meter = new SlidingSpeedMeter(2000);
    meter.reset(0, 1000);
    expect(meter.record(1_000_000, 1050)).toBe(0); // < 80ms warmup guard

    // 10 MB/s steady rate over 1s, 2s, 3s
    const speed1 = meter.record(10_000_000, 2000);
    expect(Math.round(speed1)).toBe(10_000_000);

    const speed2 = meter.record(20_000_000, 3000);
    expect(Math.round(speed2)).toBe(10_000_000);

    // After sliding past 2000ms window, old samples drop off
    const speed3 = meter.record(40_000_000, 4000);
    expect(Math.round(speed3)).toBe(15_000_000); // 30MB over [2000..4000]

    meter.reset(40_000_000, 5000);
    expect(meter.record(45_000_000, 6000)).toBe(5_000_000);
  });
});

describe('ArcadeStatsManager & getSpeedGrade', () => {
  it('maps real throughput to C/B/A/S/SSS grades and awards XP, combo, and level-ups', () => {
    const MB = 1024 * 1024;
    expect(getSpeedGrade(0).grade).toBe('IDLE');
    expect(getSpeedGrade(1.2 * MB).grade).toBe('C');
    expect(getSpeedGrade(5 * MB).grade).toBe('B');
    expect(getSpeedGrade(18 * MB).grade).toBe('A');
    expect(getSpeedGrade(42 * MB).grade).toBe('S');
    expect(getSpeedGrade(75 * MB).grade).toBe('SSS');

    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    const stats = new ArcadeStatsManager(storage);
    const r1 = stats.recordMissionComplete(32 * MB, 75 * MB);
    expect(r1.grade).toBe('SSS');
    expect(r1.combo).toBe(1);
    expect(r1.leveledUp).toBe(true);
    expect(r1.newLevel).toBeGreaterThanOrEqual(2);

    const reloaded = new ArcadeStatsManager(storage);
    expect(reloaded.getSnapshot().score).toBe(r1.earnedScore);
    expect(reloaded.getSnapshot().level).toBe(r1.newLevel);
  });
});

describe('File type classification & local chat persistence', () => {
  it('classifies common file extensions and MIME types accurately', () => {
    expect(classifyFileType('vacation.PNG', 'image/png', false)).toBe('image');
    expect(classifyFileType('clip.mp4', '', false)).toBe('video');
    expect(classifyFileType('song.flac', 'audio/flac', false)).toBe('audio');
    expect(classifyFileType('report.pdf', 'application/pdf', false)).toBe('pdf');
    expect(classifyFileType('bundle.zip', 'application/zip', false)).toBe('archive');
    expect(classifyFileType('notes.docx', '', false)).toBe('doc');
    expect(classifyFileType('budget.xlsx', '', false)).toBe('sheet');
    expect(classifyFileType('deck.pptx', '', false)).toBe('slide');
    expect(classifyFileType('main.rs', '', false)).toBe('code');
    expect(classifyFileType('installer.dmg', '', false)).toBe('app');
    expect(classifyFileType('photos', '', true)).toBe('folder');
    expect(classifyFileType('unknown.xyz', '', false)).toBe('file');
    expect(isImageFile('photo.webp', '')).toBe(true);
    expect(isImageFile('archive.tar.gz', 'application/gzip')).toBe(false);
    expect(renderFileTypeIconSvg('report.pdf', 'application/pdf')).toContain('PDF');
  });

  it('persists and clears peer chat history and unsent drafts in localStorage', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });

    const key = getPeerStorageKey({ clientId: 'peer-cid-1', name: 'MacBook' });
    expect(key).toBe('cid:peer-cid-1');
    expect(getPeerStorageKey({ name: 'Safari-Guest' })).toBe('name:Safari-Guest');

    saveChatHistory(key, [
      { id: 'm1', peerId: 'ws-old', fromSelf: true, text: 'hello', sentAt: 1000, isNew: true },
      { id: 'm2', peerId: 'ws-old', fromSelf: false, text: 'world', sentAt: 2000, isNew: true },
    ]);
    const restored = loadChatHistory(key, 'ws-new');
    expect(restored).toHaveLength(2);
    expect(restored[0].peerId).toBe('ws-new');
    expect(restored[0].isNew).toBe(false);
    expect(restored[1].text).toBe('world');

    saveChatDraft(key, 'unsent draft line');
    expect(loadChatDraft(key)).toBe('unsent draft line');
    saveChatDraft(key, '   ');
    expect(loadChatDraft(key)).toBe('');

    clearChatHistory(key);
    expect(loadChatHistory(key, 'ws-new')).toEqual([]);

    upsertTransferHistory(key, {
      transferId: 't1',
      direction: 'receive',
      title: 'photo.png',
      totalBytes: 4096,
      isFolder: false,
      fileCount: 1,
      firstFileName: 'photo.png',
      firstFileMime: 'image/png',
      transportMode: 'lan-stream',
      completedAt: 1000,
    });
    upsertTransferHistory(key, {
      transferId: 't1',
      direction: 'receive',
      title: 'photo.png',
      totalBytes: 4096,
      isFolder: false,
      fileCount: 1,
      firstFileName: 'photo.png',
      firstFileMime: 'image/png',
      transportMode: 'lan-stream',
      completedAt: 1000,
      thumbDataUrl: 'data:image/jpeg;base64,AAA',
    });
    const hist = loadTransferHistory(key);
    expect(hist).toHaveLength(1);
    expect(hist[0].thumbDataUrl).toBe('data:image/jpeg;base64,AAA');

    clearTransferHistory(key);
    expect(loadTransferHistory(key)).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('switches UI locale cleanly between zh and en for labels and durations', () => {
    const prev = getLocale();
    try {
      setLocale('en');
      expect(getLocale()).toBe('en');
      expect(getRankTitle(1)).toBe('Rookie Courier');
      expect(getRankTitle(15)).toBe('Light Legend');
      expect(getSpeedGrade(0).label).toBe('IDLE');
      expect(getSpeedGrade(64 * 1024 * 1024).label).toBe('LIGHT');
      expect(getDeviceTypeLabel('laptop')).toBe('Laptop');
      expect(formatDuration(45)).toBe('45s');
      expect(formatTransferTitle(false, undefined, [{ name: 'a.png' }, { name: 'b.pdf' }])).toBe('a.png + 1 more');
      expect(formatTransferTitle(true, 'docs', [{ name: 'x' }, { name: 'y' }])).toBe('docs (2 files)');

      setLocale('zh');
      expect(getLocale()).toBe('zh');
      expect(getRankTitle(1)).toBe('见习信使');
      expect(getSpeedGrade(0).label).toBe('待命');
      expect(getDeviceTypeLabel('laptop')).toBe('笔记本');
      expect(formatDuration(45)).toBe('45 秒');
    } finally {
      setLocale(prev);
    }
  });

  it('detects iOS standalone PWA and shares files via Web Share API without anchor navigation', async () => {
    const shareSpy = vi.fn(async (_data: { files: File[]; title: string }) => undefined);
    const canShareSpy = vi.fn(() => true);
    const createElementSpy = vi.fn();

    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      standalone: true,
      maxTouchPoints: 5,
      share: shareSpy,
      canShare: canShareSpy,
    });
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: true }),
    });
    vi.stubGlobal('document', {
      createElement: createElementSpy,
    });

    try {
      expect(isIosStandalonePwa()).toBe(true);
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
      await saveReceivedFile(blob, 'photo.png');

      expect(canShareSpy).toHaveBeenCalledTimes(1);
      expect(shareSpy).toHaveBeenCalledTimes(1);
      const arg = shareSpy.mock.calls[0][0] as { files: File[]; title: string };
      expect(arg.title).toBe('photo.png');
      expect(arg.files[0]).toBeInstanceOf(File);
      expect(arg.files[0].name).toBe('photo.png');
      expect(arg.files[0].size).toBe(4);
      expect(createElementSpy).not.toHaveBeenCalled();

      // Non-standalone Safari tab should return false
      vi.stubGlobal('navigator', {
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        standalone: false,
        maxTouchPoints: 5,
      });
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: false }),
      });
      expect(isIosStandalonePwa()).toBe(false);

      // Desktop Chrome should return false even with display-mode: standalone
      vi.stubGlobal('navigator', {
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/134.0.0.0 Safari/537.36',
        maxTouchPoints: 0,
      });
      vi.stubGlobal('window', {
        matchMedia: () => ({ matches: true }),
      });
      expect(isIosStandalonePwa()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
