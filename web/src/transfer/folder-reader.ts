/**
 * Safe relative-path sanitization and recursive directory traversal for
 * drag-and-drop folders (webkitGetAsEntry) and <input webkitdirectory>.
 */

export interface OutgoingFileItem {
  file: File;
  name: string;
  relativePath: string;
  size: number;
  mime: string;
  lastModified: number;
  fingerprint: string;
}

export interface CollectedSelection {
  files: OutgoingFileItem[];
  isFolder: boolean;
  rootName?: string;
}

export function sanitizeRelativePath(raw: string): string {
  const cleaned = raw
    .replace(/\0/g, '')
    .replace(/[\x01-\x1f\x7f]/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');

  const parts: string[] = [];
  for (const segment of cleaned.split('/')) {
    const trimmed = segment.trim();
    if (!trimmed || trimmed === '.') continue;
    if (trimmed === '..') {
      throw new Error(`Unsafe path traversal segment in "${raw}"`);
    }
    parts.push(trimmed);
  }

  if (parts.length === 0) {
    throw new Error(`Empty relative path after sanitization: "${raw}"`);
  }

  return parts.join('/');
}

export function makeFileFingerprint(file: File, relativePath: string): string {
  return `${relativePath}:${file.size}:${file.lastModified}`;
}

export function collectFromFileList(fileList: FileList | File[]): CollectedSelection {
  const arr = Array.from(fileList);
  const hasWebkitRelative = arr.some(
    (f) => typeof f.webkitRelativePath === 'string' && f.webkitRelativePath.includes('/'),
  );

  let rootName: string | undefined;
  const items: OutgoingFileItem[] = [];

  for (const file of arr) {
    const rawPath =
      hasWebkitRelative && file.webkitRelativePath ? file.webkitRelativePath : file.name;
    const relativePath = sanitizeRelativePath(rawPath);
    if (hasWebkitRelative && !rootName) {
      rootName = relativePath.split('/')[0];
    }
    items.push({
      file,
      name: file.name,
      relativePath,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      lastModified: file.lastModified,
      fingerprint: makeFileFingerprint(file, relativePath),
    });
  }

  return {
    files: items,
    isFolder: hasWebkitRelative,
    rootName,
  };
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath?: string;
  file?: (success: (f: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      success: (entries: FileSystemEntryLike[]) => void,
      error?: (err: unknown) => void,
    ) => void;
  };
}

async function readAllDirectoryEntries(entry: FileSystemEntryLike): Promise<FileSystemEntryLike[]> {
  const reader = entry.createReader?.();
  if (!reader) return [];
  const all: FileSystemEntryLike[] = [];
  while (true) {
    const batch = await new Promise<FileSystemEntryLike[]>((resolve, reject) => {
      reader.readEntries(resolve, reject);
    });
    if (batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function traverseEntry(
  entry: FileSystemEntryLike,
  prefix: string,
  out: OutgoingFileItem[],
): Promise<void> {
  const safeSeg = sanitizeRelativePath(entry.name);
  const nextPath = prefix ? `${prefix}/${safeSeg}` : safeSeg;

  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => {
      entry.file!(resolve, reject);
    });
    out.push({
      file,
      name: file.name,
      relativePath: nextPath,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      lastModified: file.lastModified,
      fingerprint: makeFileFingerprint(file, nextPath),
    });
    return;
  }

  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      await traverseEntry(child, nextPath, out);
    }
  }
}

export async function collectFromDataTransfer(dataTransfer: DataTransfer): Promise<CollectedSelection> {
  const items = Array.from(dataTransfer.items || []);
  const entries: FileSystemEntryLike[] = [];

  for (const item of items) {
    if (item.kind !== 'file') continue;
    const maybeGetEntry = (item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null })
      .webkitGetAsEntry;
    if (typeof maybeGetEntry === 'function') {
      const entry = maybeGetEntry.call(item);
      if (entry) entries.push(entry);
    }
  }

  const hasDirectory = entries.some((e) => e.isDirectory);
  if (entries.length === 0 || (!hasDirectory && (dataTransfer.files?.length ?? 0) > entries.length)) {
    return collectFromFileList(dataTransfer.files);
  }

  const files: OutgoingFileItem[] = [];
  let directoryCount = 0;
  let rootName: string | undefined;

  for (const entry of entries) {
    if (entry.isDirectory) {
      directoryCount++;
      rootName = rootName ?? sanitizeRelativePath(entry.name);
    }
    await traverseEntry(entry, '', files);
  }

  return {
    files,
    isFolder: directoryCount > 0,
    rootName: directoryCount === 1 ? rootName : directoryCount > 1 ? 'SendAny-Folder' : undefined,
  };
}

const GENERIC_CLIPBOARD_NAMES = new Set([
  '',
  'image.png',
  'image.jpg',
  'image.jpeg',
  'image.webp',
  'image.gif',
  'image.bmp',
  'image.avif',
  'blob',
]);

function extFromMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('svg')) return 'svg';
  if (lower.includes('avif')) return 'avif';
  if (lower.includes('bmp')) return 'bmp';
  if (lower.includes('pdf')) return 'pdf';
  if (lower.includes('json')) return 'json';
  return 'bin';
}

function formatStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function normalizeClipboardFiles(rawFiles: File[]): File[] {
  const stamp = formatStamp(new Date());
  const usedNames = new Set<string>();
  let genericSeq = 0;

  return rawFiles.map((file) => {
    const trimmed = (file.name || '').trim();
    const isGeneric = GENERIC_CLIPBOARD_NAMES.has(trimmed.toLowerCase());
    let finalName = trimmed;

    if (isGeneric) {
      genericSeq++;
      const ext = trimmed.includes('.')
        ? trimmed.split('.').pop()!.toLowerCase()
        : extFromMime(file.type || '');
      const prefix = (file.type || '').startsWith('image/') ? 'pasted-image' : 'pasted-file';
      finalName = genericSeq === 1 ? `${prefix}-${stamp}.${ext}` : `${prefix}-${stamp}-${genericSeq}.${ext}`;
    }

    // Ensure uniqueness within a single paste batch
    if (usedNames.has(finalName)) {
      const dotIdx = finalName.lastIndexOf('.');
      const stem = dotIdx > 0 ? finalName.slice(0, dotIdx) : finalName;
      const ext = dotIdx > 0 ? finalName.slice(dotIdx) : '';
      let n = 2;
      while (usedNames.has(`${stem}-${n}${ext}`)) n++;
      finalName = `${stem}-${n}${ext}`;
    }
    usedNames.add(finalName);

    if (finalName === file.name) {
      return file;
    }
    return new File([file], finalName, {
      type: file.type || 'application/octet-stream',
      lastModified: file.lastModified || Date.now(),
    });
  });
}

export function collectFromClipboardData(clipboardData: DataTransfer | null): CollectedSelection {
  if (!clipboardData) {
    return { files: [], isFolder: false };
  }

  const fromItems: File[] = [];
  for (const item of Array.from(clipboardData.items || [])) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile();
    if (f) fromItems.push(f);
  }

  const fromFiles = Array.from(clipboardData.files || []);
  const rawFiles = fromFiles.length > fromItems.length ? fromFiles : fromItems;
  if (rawFiles.length === 0) {
    return { files: [], isFolder: false };
  }

  return collectFromFileList(normalizeClipboardFiles(rawFiles));
}

export async function collectFromClipboardApi(): Promise<CollectedSelection> {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
    return { files: [], isFolder: false };
  }
  const items = await navigator.clipboard.read();
  const files: File[] = [];
  for (const clipItem of items) {
    const fileType =
      clipItem.types.find((t) => t.startsWith('image/')) ??
      clipItem.types.find((t) => t !== 'text/plain' && t !== 'text/html' && t !== 'text/rtf');
    if (!fileType) continue;
    const blob = await clipItem.getType(fileType);
    const ext = extFromMime(fileType);
    files.push(new File([blob], `image.${ext}`, { type: fileType, lastModified: Date.now() }));
  }
  if (files.length === 0) {
    return { files: [], isFolder: false };
  }
  return collectFromFileList(normalizeClipboardFiles(files));
}
