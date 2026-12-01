import { hasOpenModalDialog } from './dialog';
import { t } from './i18n';

export type ToastTone = 'info' | 'success' | 'warn' | 'error';

let polyfillPromise: Promise<unknown> | null = null;
function ensurePopoverPolyfill(): Promise<unknown> {
  if (Object.hasOwn(HTMLElement.prototype, 'popover')) {
    return Promise.resolve();
  }
  if (!polyfillPromise) {
    polyfillPromise = import('@oddbird/popover-polyfill');
  }
  return polyfillPromise;
}

function announceToScreenReader(message: string): void {
  const nav = navigator as Navigator & { ariaNotify?: (text: string) => void };
  if (typeof nav.ariaNotify === 'function') {
    nav.ariaNotify(message);
    return;
  }
  const live = document.getElementById('sr-live-region');
  if (live) {
    live.textContent = '';
    requestAnimationFrame(() => {
      live.textContent = message;
    });
  }
}

export class ToastManager {
  private readonly region: HTMLElement;
  private readonly queuedWhileModal: { message: string; tone: ToastTone }[] = [];

  constructor() {
    const existing = document.getElementById('toast-region');
    if (existing) {
      this.region = existing;
    } else {
      this.region = document.createElement('div');
      this.region.id = 'toast-region';
      this.region.className = 'toast-region';
      this.region.setAttribute('role', 'region');
      this.region.setAttribute('aria-label', t('通知', 'Notifications'));
      document.body.appendChild(this.region);
    }

    // Flush queued toasts after modal dialogs close.
    document.addEventListener('close', () => {
      setTimeout(() => {
        if (!hasOpenModalDialog() && this.queuedWhileModal.length > 0) {
          const next = this.queuedWhileModal.splice(0, 3);
          for (const item of next) {
            void this.show(item.message, item.tone);
          }
        }
      }, 60);
    }, true);
  }

  async show(message: string, tone: ToastTone = 'info', durationMs = 4200): Promise<void> {
    if (hasOpenModalDialog()) {
      this.queuedWhileModal.push({ message, tone });
      return;
    }

    await ensurePopoverPolyfill();

    const toast = document.createElement('div');
    toast.className = 'toast-item';
    toast.setAttribute('popover', 'manual');
    toast.dataset.tone = tone;

    const textSpan = document.createElement('span');
    textSpan.textContent = message;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', t('关闭通知', 'Dismiss notification'));
    closeBtn.textContent = '×';

    toast.append(textSpan, closeBtn);
    this.region.appendChild(toast);

    const showPopoverFn = (toast as HTMLElement & { showPopover?: () => void }).showPopover;
    if (typeof showPopoverFn === 'function') {
      showPopoverFn.call(toast);
    } else {
      toast.classList.add(':popover-open');
    }

    announceToScreenReader(message);

    let timer: number | null = null;
    const dismiss = (returnFocus = false) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const nextFocusTarget = returnFocus ? toast.nextElementSibling?.querySelector('button') : null;
      const hideFn = (toast as HTMLElement & { hidePopover?: () => void }).hidePopover;
      if (typeof hideFn === 'function') {
        try {
          hideFn.call(toast);
        } catch {
          // ignore
        }
      }
      toast.remove();
      if (nextFocusTarget instanceof HTMLElement) {
        nextFocusTarget.focus();
      }
    };

    const scheduleDismiss = () => {
      if (durationMs <= 0) return;
      if (timer !== null) clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!toast.contains(document.activeElement)) {
          dismiss(false);
        }
      }, durationMs);
    };

    closeBtn.addEventListener('click', () => dismiss(true));
    toast.addEventListener('focusin', () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
    toast.addEventListener('focusout', () => {
      scheduleDismiss();
    });

    scheduleDismiss();
  }
}
