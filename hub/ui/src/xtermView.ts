// xterm.js for the terminal drawer. Loaded lazily (dynamic import) so the map's first
// paint never waits for it.
//
// The page's Content-Security-Policy has `style-src 'self'`: no <style> blocks. xterm.js
// creates three <style> elements while it opens (scrollbar colours, the DOM renderer's
// theme, cell sizes) and fills them with text, which that policy blocks and reports.
// Here those three are created as inert <template> elements instead, for the duration of
// open() only, and every rule they would have carried is in style.css (`.tm-screen`). With
// the WebGL renderer, which draws the cells on a canvas, that leaves the page with no
// violation at all. See docs/OPEN-QUESTIONS.md (phase 1.3 ui) for the evidence.
import '@xterm/xterm/css/xterm.css';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';

/** Colours from the screen's palette (style.css :root). */
export const THEME: ITheme = {
  background: '#080D1B',
  foreground: '#D5DBEC',
  cursor: '#B4BEDB',
  cursorAccent: '#080D1B',
  selectionBackground: '#2E3A6E',
  selectionInactiveBackground: '#222C52',
  scrollbarSliderBackground: '#2A356380',
  scrollbarSliderHoverBackground: '#3A4A85A0',
  scrollbarSliderActiveBackground: '#46549AC0',
  black: '#1A2342',
  red: '#F87171',
  green: '#34D399',
  yellow: '#E9C46A',
  blue: '#60A5FA',
  magenta: '#C084FC',
  cyan: '#22D3EE',
  white: '#C9D1E8',
  brightBlack: '#5B6690',
  brightRed: '#FCA5A5',
  brightGreen: '#6EE7B7',
  brightYellow: '#F5DC9A',
  brightBlue: '#93C5FD',
  brightMagenta: '#D8B4FE',
  brightCyan: '#67E8F9',
  brightWhite: '#FFFFFF',
};

const FONT = '"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace';
const FONT_SIZE = 13;

/** Run fn with document.createElement('style') giving an inert <template> instead. */
function withoutStyleElements<T>(doc: Document, fn: () => T): T {
  const had = Object.prototype.hasOwnProperty.call(doc, 'createElement');
  const own = had ? Object.getOwnPropertyDescriptor(doc, 'createElement') : undefined;
  const make = Document.prototype.createElement;
  Object.defineProperty(doc, 'createElement', {
    configurable: true,
    writable: true,
    value: function (this: Document, tag: string, opts?: ElementCreationOptions) {
      if (String(tag).toLowerCase() === 'style') {
        const t = make.call(doc, 'template');
        t.className = 'xterm-inert-style';
        return t;
      }
      return make.call(this, tag, opts);
    },
  });
  try {
    return fn();
  } finally {
    if (own) Object.defineProperty(doc, 'createElement', own);
    else delete (doc as unknown as Record<string, unknown>).createElement;
  }
}

export interface TermView {
  renderer: 'webgl' | 'dom';
  write(bytes: Uint8Array): void;
  reset(): void;
  /** Columns and rows that fit the screen element now, or null when it has no size. */
  propose(): { cols: number; rows: number } | null;
  resize(cols: number, rows: number): void;
  size(): { cols: number; rows: number };
  setInteractive(on: boolean): void;
  focus(): void;
  blur(): void;
  /** The xterm element, for measuring its natural size. */
  element(): HTMLElement | null;
  onData(fn: (s: string) => void): void;
  onBinary(fn: (s: string) => void): void;
  dispose(): void;
}

export async function createView(parent: HTMLElement): Promise<TermView> {
  const doc = parent.ownerDocument;
  // The atlas is drawn once with whatever font is ready: wait for the bundled one.
  try {
    await doc.fonts.load(`${FONT_SIZE}px "JetBrains Mono Variable"`);
    await doc.fonts.load(`bold ${FONT_SIZE}px "JetBrains Mono Variable"`);
  } catch {
    /* fall back to the next font in the list */
  }
  const term = new Terminal({
    fontFamily: FONT,
    fontSize: FONT_SIZE,
    lineHeight: 1.12,
    theme: THEME,
    cursorBlink: false,
    cursorStyle: 'block',
    cursorInactiveStyle: 'outline',
    disableStdin: true,
    scrollback: 4000,
    allowProposedApi: false,
    drawBoldTextInBrightColors: false,
    minimumContrastRatio: 1,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  let renderer: 'webgl' | 'dom' = 'dom';
  withoutStyleElements(doc, () => {
    term.open(parent);
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => {
        // Back to the DOM renderer; it creates its <style> elements again.
        withoutStyleElements(doc, () => gl.dispose());
        renderer = 'dom';
        parent.dataset.renderer = 'dom';
      });
      term.loadAddon(gl);
      renderer = 'webgl';
    } catch {
      renderer = 'dom';
    }
  });
  parent.dataset.renderer = renderer;

  return {
    get renderer() {
      return renderer;
    },
    write: (b) => term.write(b),
    reset: () => term.reset(),
    propose: () => {
      const d = fit.proposeDimensions();
      return d && Number.isFinite(d.cols) && Number.isFinite(d.rows) && d.cols > 0 && d.rows > 0 ? { cols: d.cols, rows: d.rows } : null;
    },
    resize: (cols, rows) => {
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
    },
    size: () => ({ cols: term.cols, rows: term.rows }),
    setInteractive: (on) => {
      term.options.disableStdin = !on;
      term.options.cursorBlink = false;
      if (!on) term.blur();
    },
    focus: () => term.focus(),
    blur: () => term.blur(),
    element: () => term.element ?? null,
    onData: (fn) => void term.onData(fn),
    onBinary: (fn) => void term.onBinary(fn),
    dispose: () => term.dispose(),
  };
}
