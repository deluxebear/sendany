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

  if (entries.length === 0) {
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
