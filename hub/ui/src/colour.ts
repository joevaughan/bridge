// Colour helpers. Registry colours are arbitrary #RRGGBB values, so every
// colour used for text on the map is derived here and checked for contrast.

export const GROUND = '#0A0F1E';
export const PANEL = '#0E1528';
export const CARD = '#131B36';
export const NEUTRAL = '#8E9ABF'; // Unsorted cluster and unregistered sessions
export const AMBER = '#FBBF24';
export const GREEN = '#34D399';

type RGB = [number, number, number];

export function parseHex(hex: string | null | undefined): RGB | null {
  const m = /^#([0-9a-f]{6})$/i.exec(String(hex ?? '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]: RGB): string {
  return '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** Mix a toward b by t (0 = a, 1 = b). */
export function mix(a: string, b: string, t: number): string {
  const x = parseHex(a) ?? [0, 0, 0];
  const y = parseHex(b) ?? [0, 0, 0];
  return toHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

function lum(hex: string): number {
  const c = parseHex(hex) ?? [0, 0, 0];
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}

/** WCAG contrast ratio between two opaque colours. */
export function contrast(a: string, b: string): number {
  const la = lum(a);
  const lb = lum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Lighten toward white until the colour reaches `min` contrast on `bg`. */
export function readable(hex: string, bg = GROUND, min = 4.5): string {
  let c = parseHex(hex) ? hex.toUpperCase() : NEUTRAL;
  for (let i = 0; i < 20 && contrast(c, bg) < min; i++) c = mix(c, '#FFFFFF', 0.12);
  return c;
}

/** The project's own colour, or the neutral grey for unregistered sessions. */
export function projectColour(colour: string | null | undefined): string {
  return parseHex(colour) ? String(colour).toUpperCase() : NEUTRAL;
}

/** Cluster title colour: the project colour lifted toward white (as the mock-up). */
export function titleColour(colour: string | null | undefined): string {
  return readable(mix(projectColour(colour), '#FFFFFF', 0.4), GROUND, 7);
}

/** Title colour of a quiet (no open sessions) cluster: greyed, still >= 4.5:1. */
export function quietTitleColour(colour: string | null | undefined): string {
  return readable(mix(projectColour(colour), NEUTRAL, 0.55), GROUND, 4.6);
}
