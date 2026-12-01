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

export function renderInstallIconSvg(): string {
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
    <polyline points="7 10 12 15 17 10"/>
    <line x1="12" x2="12" y1="15" y2="3"/>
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
