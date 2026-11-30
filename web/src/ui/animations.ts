import { renderPaperPlaneSvg, renderWingedParcelSvg } from './icons';

function reducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

function getFlightLayer(): HTMLElement {
  let layer = document.getElementById('flight-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'flight-layer';
    layer.className = 'flight-layer';
    layer.setAttribute('aria-hidden', 'true');
    document.body.appendChild(layer);
  }
  return layer;
}

function spawnSparkleTrail(x: number, y: number, color: string): void {
  if (reducedMotion()) return;
  const layer = getFlightLayer();
  const dot = document.createElement('div');
  dot.className = 'sparkle-dot';
  dot.style.left = `${x}px`;
  dot.style.top = `${y}px`;
  dot.style.backgroundColor = color;
  layer.appendChild(dot);

  const anim = dot.animate(
    [
      { transform: 'translate(-50%, -50%) scale(1)', opacity: 0.9 },
      { transform: 'translate(-50%, -50%) scale(0.1)', opacity: 0 },
    ],
    { duration: 360, easing: 'ease-out', fill: 'forwards' },
  );
  anim.onfinish = () => dot.remove();
}

export function launchPaperPlane(fromEl: HTMLElement | null, toEl: HTMLElement | null): void {
  if (reducedMotion() || !fromEl || !toEl) return;
  const fromRect = fromEl.getBoundingClientRect();
  const toRect = toEl.getBoundingClientRect();
  if (fromRect.width === 0 || toRect.width === 0) return;

  const startX = fromRect.left + fromRect.width / 2;
  const startY = fromRect.top + fromRect.height / 2;
  const endX = toRect.left + toRect.width / 2;
  const endY = Math.max(24, toRect.top + toRect.height * 0.45);

  const layer = getFlightLayer();
  const token = document.createElement('div');
  token.className = 'flying-token';
  token.innerHTML = renderPaperPlaneSvg(30);
  token.style.left = '0px';
  token.style.top = '0px';
  layer.appendChild(token);

  const dx = endX - startX;
  const midX = startX + dx * 0.45 - 32;
  const midY = Math.min(startY, endY) - 68;

  spawnSparkleTrail(startX, startY, '#FF5D3A');
  setTimeout(() => spawnSparkleTrail(midX, midY, '#FFB347'), 110);

  const anim = token.animate(
    [
      { transform: `translate(${startX - 16}px, ${startY - 16}px) scale(0.7) rotate(-12deg)`, opacity: 0.95 },
      { transform: `translate(${midX - 16}px, ${midY - 16}px) scale(1.15) rotate(8deg)`, opacity: 1, offset: 0.55 },
      { transform: `translate(${endX - 16}px, ${endY - 16}px) scale(0.55) rotate(18deg)`, opacity: 0 },
    ],
    { duration: 480, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
  );
  anim.onfinish = () => token.remove();
}

export function launchWingedParcel(fromEl: HTMLElement | null, toEl: HTMLElement | null): void {
  if (reducedMotion() || !fromEl || !toEl) return;
  const fromRect = fromEl.getBoundingClientRect();
  const toRect = toEl.getBoundingClientRect();
  if (fromRect.width === 0 || toRect.width === 0) return;

  const startX = fromRect.left + fromRect.width / 2;
  const startY = fromRect.top + fromRect.height / 2;
  const endX = toRect.left + toRect.width / 2;
  const endY = toRect.top + 36;

  const layer = getFlightLayer();
  const token = document.createElement('div');
  token.className = 'flying-token';
  token.innerHTML = renderWingedParcelSvg(34);
  layer.appendChild(token);

  const midX = (startX + endX) / 2;
  const midY = Math.min(startY, endY) - 72;

  const anim = token.animate(
    [
      { transform: `translate(${startX - 17}px, ${startY - 17}px) scale(0.75)`, opacity: 0.95 },
      { transform: `translate(${midX - 17}px, ${midY - 17}px) scale(1.2) rotate(-8deg)`, opacity: 1, offset: 0.5 },
      { transform: `translate(${endX - 17}px, ${endY - 17}px) scale(0.65) rotate(6deg)`, opacity: 0 },
    ],
    { duration: 540, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
  );
  anim.onfinish = () => token.remove();
}

export function burstVerificationConfetti(targetEl: HTMLElement | null): void {
  if (reducedMotion() || !targetEl) return;
  const rect = targetEl.getBoundingClientRect();
  if (rect.width === 0) return;
  const cx = rect.left + rect.width - 44;
  const cy = rect.top + 22;
  const colors = ['#FF5D3A', '#0D8A66', '#2563EB', '#FFB347', '#EC4899'];
  const layer = getFlightLayer();

  for (let i = 0; i < 8; i++) {
    const angle = (Math.PI * 2 * i) / 8 + (i % 2 === 0 ? 0.15 : -0.15);
    const dist = 26 + (i % 3) * 14;
    const dot = document.createElement('div');
    dot.className = 'sparkle-dot';
    dot.style.left = `${cx}px`;
    dot.style.top = `${cy}px`;
    dot.style.backgroundColor = colors[i % colors.length];
    layer.appendChild(dot);

    const tx = Math.cos(angle) * dist;
    const ty = Math.sin(angle) * dist;
    const anim = dot.animate(
      [
        { transform: 'translate(-50%, -50%) scale(1)', opacity: 1 },
        { transform: `translate(calc(-50% + ${tx}px), calc(-50% + ${ty}px)) scale(0.2)`, opacity: 0 },
      ],
      { duration: 520, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
    );
    anim.onfinish = () => dot.remove();
  }
}
