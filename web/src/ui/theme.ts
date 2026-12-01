export type ThemeStyle = 'arcade';
export type ColorScheme = 'light' | 'dark';

const STORAGE_SCHEME_KEY = 'sendany_color_scheme';

const ARCADE_META_COLORS: Record<ColorScheme, string> = {
  dark: '#0b091e',
  light: '#fbf6e9',
};

export interface ThemeChangeEvent {
  theme: ThemeStyle;
  scheme: ColorScheme;
}

export class ThemeManager {
  private readonly theme: ThemeStyle = 'arcade';
  private scheme: ColorScheme;
  private readonly listeners = new Set<(ev: ThemeChangeEvent) => void>();

  constructor() {
    const savedScheme = localStorage.getItem(STORAGE_SCHEME_KEY);
    this.scheme = savedScheme === 'light' || savedScheme === 'dark' ? savedScheme : 'dark';
    this.apply();
  }

  getTheme(): ThemeStyle {
    return this.theme;
  }

  getScheme(): ColorScheme {
    return this.scheme;
  }

  toggleScheme(): void {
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
      meta.content = ARCADE_META_COLORS[this.scheme];
    }
  }

  private emit(): void {
    const ev: ThemeChangeEvent = { theme: this.theme, scheme: this.scheme };
    for (const cb of this.listeners) {
      cb(ev);
    }
  }
}
