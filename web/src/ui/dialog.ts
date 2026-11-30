/**
 * Native <dialog> helpers strictly aligned with modern-web-guidance:
 * - Supports top-layer exit animation fallback (data-closing + getAnimations) when overlay/display transition is missing.
 * - Supports closedby="any" pointer fallback for Safari.
 * - Resets dialog.returnValue = '' in close handlers to prevent stale values.
 */

let supportsDisplayTransition: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit(): boolean {
  return window.CSS?.supports?.('overlay', 'auto') === true && canTransitionDisplay();
}

export async function closeTopLayerDialog(
  dialog: HTMLDialogElement,
  returnValue = '',
): Promise<void> {
  if (!dialog.open) return;

  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }

  dialog.close(returnValue);
}

export function wireDialogEnhancements(
  dialog: HTMLDialogElement,
  onClose?: (returnValue: string) => void,
): void {
  dialog.addEventListener('cancel', (event) => {
    if (dialog.getAttribute('closedby') === 'none') {
      return;
    }
    event.preventDefault();
    void closeTopLayerDialog(dialog);
  });

  dialog.addEventListener('close', () => {
    const val = dialog.returnValue;
    dialog.returnValue = '';
    onClose?.(val);
  });

  if (!('closedBy' in HTMLDialogElement.prototype) && dialog.getAttribute('closedby') === 'any') {
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) {
        void closeTopLayerDialog(dialog);
      }
      pressedOutside = false;
    });
  }
}

export function hasOpenModalDialog(): boolean {
  return document.querySelector('dialog:modal') !== null;
}
