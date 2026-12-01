export type ThemeStyle = 'orbit' | 'tactile' | 'radar' | 'arcade';
export type ColorScheme = 'light' | 'dark';

const STORAGE_THEME_KEY = 'sendany_theme_style';
const STORAGE_SCHEME_KEY = 'sendany_color_scheme';

const THEME_META_COLORS: Record<ThemeStyle, Record<ColorScheme, string>> = {
  orbit: {
    light: '#f3f7ff',
    dark: '#0b1120',
  },
  tactile: {
    light: '#f2f1ec',
    dark: '#151618',
  },
  radar: {
    dark: '#040810',
    light: '#eef5f4',
  },
  arcade: {
    dark: '#0b091e',
    light: '#fbf6e9',
  },
};

export interface ThemeChangeEvent {
  theme: ThemeStyle;
  scheme: ColorScheme;
}

export class ThemeManager {
  private theme: ThemeStyle;
  private scheme: ColorScheme;
  private manualSchemeOverride = false;
  private readonly listeners = new Set<(ev: ThemeChangeEvent) => void>();

  constructor() {
    const savedTheme = localStorage.getItem(STORAGE_THEME_KEY);
    this.theme =
      savedTheme === 'orbit' || savedTheme === 'tactile' || savedTheme === 'radar' || savedTheme === 'arcade'
        ? savedTheme
        : 'orbit';

    const savedScheme = localStorage.getItem(STORAGE_SCHEME_KEY);
    if (savedScheme === 'light' || savedScheme === 'dark') {
      this.scheme = savedScheme;
      this.manualSchemeOverride = true;
    } else {
      this.scheme = this.theme === 'radar' || this.theme === 'arcade' ? 'dark' : 'light';
    }

    this.apply();
  }

  getTheme(): ThemeStyle {
    return this.theme;
  }

  getScheme(): ColorScheme {
    return this.scheme;
  }

  setTheme(next: ThemeStyle): void {
    if (next === this.theme) return;
    this.theme = next;
    localStorage.setItem(STORAGE_THEME_KEY, next);

    if (!this.manualSchemeOverride) {
      this.scheme = next === 'radar' || next === 'arcade' ? 'dark' : 'light';
    }

    this.apply();
    this.emit();
  }

  toggleScheme(): void {
    this.manualSchemeOverride = true;
    this.scheme = this.scheme === 'light' ? 'dark' : 'light';
    localStorage.setItem(STORAGE_SCHEME_KEY, this.scheme);
    this.apply();
    this.emit();
  }

  onChange(cb: (ev: ThemeChangeEvent) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private apply(): void {
    const root = document.documentElement;
    root.dataset.theme = this.theme;
    root.dataset.scheme = this.scheme;
    root.style.colorScheme = this.scheme;

    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (meta) {
      meta.content = THEME_META_COLORS[this.theme][this.scheme];
    }
  }

  private emit(): void {
    const ev: ThemeChangeEvent = { theme: this.theme, scheme: this.scheme };
    for (const cb of this.listeners) {
      cb(ev);
    }
  }
}
