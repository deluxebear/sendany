import { encode } from 'uqr';
import { t } from './i18n';

export function renderQrSvg(text: string): string {
  const qr = encode(text, { ecc: 'M', border: 2 });
  const size = qr.size;
  let rects = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (qr.data[y][x]) {
        rects += `<rect x="${x}" y="${y}" width="1" height="1" rx="0.22"/>`;
      }
    }
  }
  return `<svg viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${t('加入二维码', 'Join QR Code')}"><rect width="${size}" height="${size}" fill="#FFFFFF"/> <g fill="#14213D">${rects}</g></svg>`;
}
