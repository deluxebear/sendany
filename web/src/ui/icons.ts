import type { DeviceType } from '../net/signaling';
import type { ColorScheme } from './theme';

const AVATAR_PALETTES = [
  { bg: 'rgb(255 93 58 / 0.14)', stroke: '#e8502c', cheek: '#ff9278' },
  { bg: 'rgb(37 99 235 / 0.14)', stroke: '#3b82f6', cheek: '#93c5fd' },
  { bg: 'rgb(13 138 102 / 0.15)', stroke: '#10b981', cheek: '#6ee7b7' },
  { bg: 'rgb(217 119 6 / 0.15)', stroke: '#f59e0b', cheek: '#fcd34d' },
  { bg: 'rgb(139 92 246 / 0.15)', stroke: '#8b5cf6', cheek: '#c4b5fd' },
];

export function pickAvatarPalette(peerId: string) {
  let sum = 0;
  for (let i = 0; i < peerId.length; i++) {
    sum = (sum + peerId.charCodeAt(i) * (i + 1)) % AVATAR_PALETTES.length;
  }
  return AVATAR_PALETTES[sum];
}

export function renderDeviceMascotSvg(deviceType: DeviceType, peerId: string, size = 36): string {
  const palette = pickAvatarPalette(peerId);
  const face = `
    <circle cx="20" cy="22" r="1.8" fill="#14213D"/>
    <circle cx="28" cy="22" r="1.8" fill="#14213D"/>
    <ellipse cx="17.5" cy="25.2" rx="2.1" ry="1.2" fill="${palette.cheek}"/>
    <ellipse cx="30.5" cy="25.2" rx="2.1" ry="1.2" fill="${palette.cheek}"/>
    <path d="M21.5 25.4C22.7 27 25.3 27 26.5 25.4" stroke="#14213D" stroke-width="1.7" stroke-linecap="round"/>
  `;

  if (deviceType === 'phone') {
    return `<svg viewBox="0 0 48 48" width="${size}" height="${size}" fill="none" aria-hidden="true">
      <rect x="13" y="6" width="22" height="36" rx="6" fill="#FFFFFF" stroke="${palette.stroke}" stroke-width="2.4"/>
      <rect x="19" y="9.5" width="10" height="2" rx="1" fill="${palette.stroke}" opacity="0.45"/>
      <circle cx="24" cy="37.5" r="1.6" fill="${palette.stroke}" opacity="0.55"/>
      ${face}
    </svg>`;
  }

  if (deviceType === 'tablet') {
    return `<svg viewBox="0 0 48 48" width="${size}" height="${size}" fill="none" aria-hidden="true">
      <rect x="9" y="8" width="30" height="32" rx="5.5" fill="#FFFFFF" stroke="${palette.stroke}" stroke-width="2.4"/>
      <circle cx="24" cy="36" r="1.5" fill="${palette.stroke}" opacity="0.55"/>
      ${face}
    </svg>`;
  }

  if (deviceType === 'desktop') {
    return `<svg viewBox="0 0 48 48" width="${size}" height="${size}" fill="none" aria-hidden="true">
      <rect x="7" y="9" width="34" height="24" rx="5" fill="#FFFFFF" stroke="${palette.stroke}" stroke-width="2.4"/>
      <path d="M19 33V39M29 33V39M15 39H33" stroke="${palette.stroke}" stroke-width="2.4" stroke-linecap="round"/>
      ${face}
    </svg>`;
  }

  return `<svg viewBox="0 0 48 48" width="${size}" height="${size}" fill="none" aria-hidden="true">
    <rect x="10" y="10" width="28" height="20" rx="4.5" fill="#FFFFFF" stroke="${palette.stroke}" stroke-width="2.4"/>
    <path d="M6 34C6 32.5 7.2 31.5 8.7 31.5H39.3C40.8 31.5 42 32.5 42 34C42 35.6 40.7 37 39 37H9C7.3 37 6 35.6 6 34Z" fill="#FFFFFF" stroke="${palette.stroke}" stroke-width="2.2"/>
    ${face}
  </svg>`;
}

export function renderWingedParcelSvg(size = 26): string {
  return `<svg viewBox="0 0 36 36" width="${size}" height="${size}" fill="none" aria-hidden="true">
    <path d="M6 16C3 14 2 11 5 10C8 9 11 12 12 15" fill="#FFFFFF" stroke="#2563EB" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M30 16C33 14 34 11 31 10C28 9 25 12 24 15" fill="#FFFFFF" stroke="#2563EB" stroke-width="1.8" stroke-linecap="round"/>
    <rect x="10" y="10" width="16" height="16" rx="4.5" fill="#FFB347" stroke="#14213D" stroke-width="1.8"/>
    <path d="M10 15.5H26" stroke="#14213D" stroke-width="1.6"/>
    <circle cx="15.5" cy="19.5" r="1.2" fill="#14213D"/>
    <circle cx="20.5" cy="19.5" r="1.2" fill="#14213D"/>
    <path d="M16.5 22C17.3 23 18.7 23 19.5 22" stroke="#14213D" stroke-width="1.4" stroke-linecap="round"/>
  </svg>`;
}

export function renderPaperPlaneSvg(size = 28): string {
  return `<svg viewBox="0 0 36 36" width="${size}" height="${size}" fill="none" aria-hidden="true">
    <path d="M4 18L31 6L22 30L16 21L4 18Z" fill="#FF5D3A" stroke="#14213D" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M16 21L31 6" stroke="#FFFFFF" stroke-width="1.6" stroke-linecap="round"/>
  </svg>`;
}

export function renderVerifiedCheckSvg(size = 24): string {
  return `<svg viewBox="0 0 28 28" width="${size}" height="${size}" fill="none" aria-hidden="true">
    <circle cx="14" cy="14" r="12" fill="#0D8A66"/>
    <path d="M8.5 14.2L12.3 18L19.8 10.5" stroke="#FFFFFF" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}

export function renderSchemeIconSvg(scheme: ColorScheme): string {
  if (scheme === 'dark') {
    // Sun icon to switch back to light
    return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4"/>
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>
    </svg>`;
  }
  // Moon icon to switch to dark
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>
  </svg>`;
}

export function renderSoundIconSvg(enabled: boolean): string {
  if (enabled) {
    return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
    <line x1="22" x2="16" y1="9" y2="15"/>
    <line x1="16" x2="22" y1="9" y2="15"/>
  </svg>`;
}

export function renderRelayServerSvg(size = 28): string {
  return `<svg viewBox="0 0 36 36" width="${size}" height="${size}" fill="none" aria-hidden="true">
    <rect x="5" y="6" width="26" height="10" rx="3" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.9"/>
    <rect x="5" y="20" width="26" height="10" rx="3" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.9"/>
    <circle cx="10.5" cy="11" r="1.6" fill="#10b981"/>
    <circle cx="10.5" cy="25" r="1.6" fill="#3b82f6"/>
    <line x1="15" y1="11" x2="26" y2="11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity="0.65"/>
    <line x1="15" y1="25" x2="24" y2="25" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity="0.65"/>
    <path d="M20.5 14.5L17.5 19H21.5L18.5 23.5" stroke="#f59e0b" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}

export type FileIconKind =
  | 'folder'
  | 'image'
  | 'video'
  | 'audio'
  | 'archive'
  | 'pdf'
  | 'doc'
  | 'sheet'
  | 'slide'
  | 'code'
  | 'app'
  | 'file';

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif', 'ico']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', 'flv', 'wmv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'opus', 'wma']);
const ARCHIVE_EXTS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'tgz']);
const DOC_EXTS = new Set(['doc', 'docx', 'rtf', 'txt', 'md', 'markdown', 'pages', 'odt']);
const SHEET_EXTS = new Set(['xls', 'xlsx', 'csv', 'tsv', 'numbers', 'ods']);
const SLIDE_EXTS = new Set(['ppt', 'pptx', 'key', 'odp']);
const CODE_EXTS = new Set([
  'js', 'ts', 'tsx', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt', 'swift',
  'c', 'cc', 'cpp', 'h', 'hpp', 'css', 'scss', 'html', 'htm', 'json', 'yaml', 'yml',
  'toml', 'xml', 'sql', 'sh', 'bash', 'zsh', 'vue', 'svelte', 'php', 'rb',
]);
const APP_EXTS = new Set(['exe', 'msi', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'ipa', 'appimage', 'iso', 'bin']);

function fileExt(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const idx = base.lastIndexOf('.');
  if (idx <= 0 || idx === base.length - 1) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function isImageFile(filename: string, mime = ''): boolean {
  if (mime.toLowerCase().startsWith('image/')) return true;
  return IMAGE_EXTS.has(fileExt(filename));
}

export function classifyFileType(filename: string, mime = '', isFolder = false): FileIconKind {
  if (isFolder) return 'folder';
  const m = mime.toLowerCase();
  const ext = fileExt(filename);
  if (m.startsWith('image/') || IMAGE_EXTS.has(ext)) return 'image';
  if (m.startsWith('video/') || VIDEO_EXTS.has(ext)) return 'video';
  if (m.startsWith('audio/') || AUDIO_EXTS.has(ext)) return 'audio';
  if (m === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (ARCHIVE_EXTS.has(ext) || m.includes('zip') || m.includes('compressed') || m.includes('archive')) return 'archive';
  if (SHEET_EXTS.has(ext)) return 'sheet';
  if (SLIDE_EXTS.has(ext)) return 'slide';
  if (DOC_EXTS.has(ext) || m.startsWith('text/plain') || m === 'text/markdown') return 'doc';
  if (CODE_EXTS.has(ext) || m.includes('json') || m.includes('javascript') || m.includes('typescript')) return 'code';
  if (APP_EXTS.has(ext)) return 'app';
  return 'file';
}

export function renderFileTypeIconSvg(
  filename: string,
  mime = '',
  isFolder = false,
  size = 28,
): string {
  const kind = classifyFileType(filename, mime, isFolder);

  if (kind === 'folder') {
    return `<svg viewBox="0 0 32 32" width="${size}" height="${size}" fill="none" aria-hidden="true">
      <path d="M4 9.5A2.5 2.5 0 0 1 6.5 7h5.2l2.1 2.5H25.5A2.5 2.5 0 0 1 28 12v12.5A2.5 2.5 0 0 1 25.5 27h-19A2.5 2.5 0 0 1 4 24.5V9.5Z" fill="#f59e0b" fill-opacity="0.18" stroke="#d97706" stroke-width="1.9" stroke-linejoin="round"/>
      <path d="M4 13h24" stroke="#d97706" stroke-width="1.5" opacity="0.65"/>
    </svg>`;
  }

  const palette: Record<Exclude<FileIconKind, 'folder'>, { stroke: string; fill: string; badge?: string }> = {
    image: { stroke: '#ec4899', fill: '#ec4899' },
    video: { stroke: '#8b5cf6', fill: '#8b5cf6' },
    audio: { stroke: '#10b981', fill: '#10b981' },
    archive: { stroke: '#f59e0b', fill: '#f59e0b', badge: 'ZIP' },
    pdf: { stroke: '#ef4444', fill: '#ef4444', badge: 'PDF' },
    doc: { stroke: '#3b82f6', fill: '#3b82f6', badge: 'DOC' },
    sheet: { stroke: '#059669', fill: '#059669', badge: 'XLS' },
    slide: { stroke: '#f97316', fill: '#f97316', badge: 'PPT' },
    code: { stroke: '#06b6d4', fill: '#06b6d4' },
    app: { stroke: '#6366f1', fill: '#6366f1', badge: 'APP' },
    file: { stroke: 'currentColor', fill: 'currentColor' },
  };
  const { stroke, fill, badge } = palette[kind];

  let detail = '';
  if (kind === 'image') {
    detail = `<circle cx="12.5" cy="14" r="1.7" fill="${stroke}"/><path d="M9.5 23.5l4.2-4.4 2.8 2.8 2.4-2.5 3.6 4.1H9.5Z" fill="${fill}" fill-opacity="0.72"/>`;
  } else if (kind === 'video') {
    detail = `<path d="M13.5 14.5l7 4-7 4v-8Z" fill="${fill}" stroke="${stroke}" stroke-width="1.3" stroke-linejoin="round"/>`;
  } else if (kind === 'audio') {
    detail = `<path d="M14.5 22V14l6-1.4V20.5" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12.8" cy="22" r="2" fill="${fill}"/><circle cx="18.8" cy="20.5" r="2" fill="${fill}"/>`;
  } else if (kind === 'code') {
    detail = `<path d="M13 15.5l-3 3 3 3M19 15.5l3 3-3 3M17 14l-2 9" stroke="${stroke}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`;
  } else if (badge) {
    detail = `<rect x="8.8" y="15.2" width="14.4" height="7.6" rx="2" fill="${fill}"/><text x="16" y="20.8" text-anchor="middle" font-size="5.6" font-weight="800" font-family="ui-sans-serif, system-ui, sans-serif" fill="#ffffff">${badge}</text>`;
  } else {
    detail = `<path d="M11 16h10M11 20h10M11 24h6.5" stroke="${stroke}" stroke-width="1.7" stroke-linecap="round" opacity="0.78"/>`;
  }

  return `<svg viewBox="0 0 32 32" width="${size}" height="${size}" fill="none" aria-hidden="true">
    <path d="M8 4.5h10.8L25 10.7V25.5A2 2 0 0 1 23 27.5H8a2 2 0 0 1-2-2v-19a2 2 0 0 1 2-2Z" fill="${fill}" fill-opacity="0.12" stroke="${stroke}" stroke-width="1.85" stroke-linejoin="round"/>
    <path d="M18.5 4.5V11H25" stroke="${stroke}" stroke-width="1.75" stroke-linejoin="round"/>
    ${detail}
  </svg>`;
}
