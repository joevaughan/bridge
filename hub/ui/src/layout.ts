// Map geometry. Everything here is a pure function of its arguments, so the
// map is the same on every visit for the same registry and session set.
//
// Slots: registered projects take slots 0..n-1 in registry order; one more
// slot, the last, is reserved for the Unsorted cluster whether or not it is
// drawn, so unregistered sessions appearing never moves a project.
//
// Clusters sit in rows above and below the YOU beacon, in reading order:
// the rows above first, then the rows below; Unsorted is the last cell of the
// bottom row. In the rows next to the beacon, clusters clear of the beacon
// dip toward it, which bends the rows into the ring of the approved mock-up.

export const MAX_NODES = 6;

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface ClusterGeom {
  x: number;
  y: number;
  /** Radius of the disc and dashed ring; nodes sit on this ring. */
  r: number;
  /** Half-extents of the footprint: nothing of this cluster is drawn outside it. */
  hw: number;
  hh: number;
  /** +1 for clusters above the beacon, -1 below (nodes favour the side facing YOU). */
  facing: 1 | -1;
  box: Box;
}

export interface BeaconGeom {
  x: number;
  y: number;
  r: number;
  /** Baseline of the waiting line under YOU. */
  lineY: number;
  box: Box;
}

export interface MapLayout {
  width: number;
  height: number;
  cols: number;
  beacon: BeaconGeom;
  /** Indexed by registry slot. */
  clusters: ClusterGeom[];
  unsorted: ClusterGeom;
}

// Sizes in viewBox units.
const MARGIN_X = 14;
const MARGIN_Y = 14;
const GAP_X = 12; // between footprints in a row
const GAP_Y = 16; // between rows
const BEACON_R = 32;
const BEACON_HALF_W = 138; // the waiting line is ~250 wide at 13px
const BEACON_ABOVE = 60; // room for the glow above the ring
const BEACON_BELOW = 68;
const BEACON_CLEAR = 10;
const V_ALLOW = 30; // node radius + label beyond the ring, above and below
const DIP = 50;
/** Row gaps are stretched (up to STRETCH_MAX each) toward this width:height ratio. */
const TARGET_ASPECT = 1.5;
const STRETCH_MAX = 120;

export interface GridPlan {
  cols: number;
  /** Cells per row above the beacon, farthest row first. */
  top: number[];
  /** Clusters level with the beacon, one each side (0 or 2). */
  flank: 0 | 2;
  /** Cells per row below the beacon, nearest row first. */
  bottom: number[];
}

function rowsOf(n: number, cols: number): number[] {
  if (n <= 0) return [];
  const k = Math.ceil(n / cols);
  const base = Math.floor(n / k);
  const extra = n % k;
  return Array.from({ length: k }, (_, i) => base + (i < extra ? 1 : 0));
}

/** How `total` cells (projects plus the reserved Unsorted cell) are arranged around YOU. */
export function grid(total: number): GridPlan {
  const t = Math.max(1, Math.floor(total));
  if (t === 1) return { cols: 3, top: [], flank: 0, bottom: [1] };
  if (t <= 6) return { cols: 3, top: [Math.ceil(t / 2)], flank: 0, bottom: [Math.floor(t / 2)] };
  if (t <= 8) return { cols: 3, top: [3], flank: 2, bottom: [t - 5] };
  const rest = t - 2;
  const up = Math.ceil(rest / 2);
  // Farthest row first above; nearest row first below. Fuller rows sit next to YOU.
  return { cols: 4, top: rowsOf(up, 4).reverse(), flank: 2, bottom: rowsOf(rest - up, 4) };
}

const overlapsX = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1;

export function boxesOverlap(a: Box, b: Box): boolean {
  return overlapsX(a, b) && a.y0 < b.y1 && b.y0 < a.y1;
}

function geomFor(plan: GridPlan, total: number): { width: number; r: number } {
  if (total === 1) return { width: 920, r: 76 }; // no registry: one generous Unsorted cluster
  return plan.cols <= 3 ? { width: 920, r: 62 } : { width: 1080, r: 54 };
}

/** Layout for a registry of `projectCount` projects (0 when there is no registry). */
export function mapLayout(projectCount: number): MapLayout {
  const n = Math.max(0, Math.floor(projectCount));
  const plan = grid(n + 1);
  const { width, r } = geomFor(plan, n + 1);
  const cellW = (width - 2 * MARGIN_X) / plan.cols;
  const hw = cellW / 2 - GAP_X / 2;
  const hh = r + V_ALLOW;
  const bx = width / 2;
  const beaconBox: Box = { x0: bx - BEACON_HALF_W, y0: -BEACON_ABOVE, x1: bx + BEACON_HALF_W, y1: BEACON_BELOW };
  const clear = { x0: beaconBox.x0 - BEACON_CLEAR, x1: beaconBox.x1 + BEACON_CLEAR };
  const maxDx = ((plan.cols - 1) / 2) * cellW;

  const build = (extra: number) => {
    const step = 2 * hh + GAP_Y + extra;
    // Distance from the beacon's centre to the nearest row's centre, each side.
    const nearUp = plan.flank ? step : BEACON_ABOVE + BEACON_CLEAR + hh + extra;
    const nearDown = plan.flank ? step : BEACON_BELOW + BEACON_CLEAR + hh + extra;
    const cells: { x: number; y: number; facing: 1 | -1 }[] = [];
    const row = (count: number, y: number, facing: 1 | -1, near: boolean) => {
      for (let i = 0; i < count; i++) {
        const x = bx + (i - (count - 1) / 2) * cellW;
        let dip = 0;
        if (near && !plan.flank && maxDx > 0 && (x + hw <= clear.x0 || x - hw >= clear.x1)) {
          dip = DIP * Math.min(1, Math.pow(Math.abs(x - bx) / maxDx, 2));
        }
        cells.push({ x, y: y + dip * facing, facing });
      }
    };
    plan.top.forEach((count, i) => {
      const k = plan.top.length - 1 - i; // 0 = nearest
      row(count, -(nearUp + k * step), 1, k === 0);
    });
    if (plan.flank) {
      const fx = plan.cols === 3 ? cellW : 1.5 * cellW;
      // The left flank faces right toward YOU and the right one faces left; above-style nodes read fine.
      cells.push({ x: bx - fx, y: 0, facing: 1 }, { x: bx + fx, y: 0, facing: 1 });
    }
    plan.bottom.forEach((count, k) => row(count, nearDown + k * step, -1, k === 0));
    const ys = cells.map((c) => c.y);
    const minY = Math.min(beaconBox.y0, ...ys.map((y) => y - hh));
    const maxY = Math.max(beaconBox.y1, ...ys.map((y) => y + hh));
    return { cells, minY, maxY };
  };

  let g = build(0);
  const gaps = plan.top.length + plan.bottom.length;
  const natural = g.maxY - g.minY + 2 * MARGIN_Y;
  if (gaps > 0 && natural < width / TARGET_ASPECT) {
    g = build(Math.min(STRETCH_MAX, (width / TARGET_ASPECT - natural) / gaps));
  }
  const dy = MARGIN_Y - g.minY;
  const placed: ClusterGeom[] = g.cells.map((c) => ({
    x: c.x,
    y: c.y + dy,
    r,
    hw,
    hh,
    facing: c.facing,
    box: { x0: c.x - hw, x1: c.x + hw, y0: c.y + dy - hh, y1: c.y + dy + hh },
  }));
  return {
    width,
    height: Math.round(g.maxY - g.minY + 2 * MARGIN_Y),
    cols: plan.cols,
    beacon: {
      x: bx,
      y: dy,
      r: BEACON_R,
      lineY: dy + 58,
      box: { x0: beaconBox.x0, x1: beaconBox.x1, y0: beaconBox.y0 + dy, y1: beaconBox.y1 + dy },
    },
    clusters: placed.slice(0, n),
    unsorted: placed[n],
  };
}

// ---- text measurement (estimate; tests and layout use the same numbers) ----

export type Face = 'sans' | 'head' | 'mono';

const NARROW = new Set('iljtfrI!.,:;|\'()[] ');
const WIDE = new Set('mwMWQ@%&');

/** Estimated advance width of `s` at `size` px. Deliberately generous. */
export function textWidth(s: string, size: number, face: Face = 'sans'): number {
  if (face === 'mono') return s.length * 0.61 * size;
  let em = 0;
  for (const ch of s) {
    if (NARROW.has(ch)) em += 0.32;
    else if (WIDE.has(ch)) em += 0.86;
    else if (ch >= 'A' && ch <= 'Z') em += 0.68;
    else if (ch >= '0' && ch <= '9') em += 0.6;
    else em += 0.57;
  }
  return em * size * (face === 'head' ? 1.08 : 1.04);
}

/** Cut `s` with an ellipsis so it fits `max` px. */
export function fitText(s: string, max: number, size: number, face: Face = 'sans'): string {
  if (textWidth(s, size, face) <= max) return s;
  const chars = [...s];
  while (chars.length > 1 && textWidth(chars.join('') + '…', size, face) > max) chars.pop();
  return chars.join('').trimEnd() + '…';
}

// ---- cluster contents -----------------------------------------------------

export const LABEL_SIZE = 12;
export const TITLE_SIZE = 15;
export const HOSTS_SIZE = 10.5;
export const NODE_R = 8;
export const SAT_R = 3.2;

/** Node angles (degrees, screen coordinates: 0 = right, 90 = down) for an above-YOU cluster. */
const PATTERNS: number[][] = [
  [],
  [90],
  [125, 55],
  [125, 55, -90],
  [125, 55, -125, -55],
  [125, 55, -125, -55, 90],
  [125, 55, -125, -55, 90, -90],
];

export type Anchor = 'start' | 'middle' | 'end';

export interface NodeSpec {
  label: string;
  subagents: number;
}

export interface NodeGeom {
  x: number;
  y: number;
  angle: number;
  label: { x: number; y: number; anchor: Anchor; text: string; box: Box };
  satellites: { x: number; y: number }[];
  /** Subagents beyond the three satellites. */
  more: number;
}

export interface TitleGeom {
  name: { x: number; y: number; text: string };
  hosts: { x: number; y: number; text: string };
  box: Box;
}

export function titleLayout(c: ClusterGeom, name: string, hosts: string): TitleGeom {
  const max = 2 * c.hw - 8;
  const nm = fitText(name, max, TITLE_SIZE, 'head');
  const hs = fitText(hosts, max, HOSTS_SIZE, 'mono');
  const w = Math.max(textWidth(nm, TITLE_SIZE, 'head'), textWidth(hs, HOSTS_SIZE, 'mono'));
  return {
    name: { x: c.x, y: c.y - 3, text: nm },
    hosts: { x: c.x, y: c.y + 12, text: hs },
    box: { x0: c.x - w / 2, x1: c.x + w / 2, y0: c.y - 3 - TITLE_SIZE * 0.78, y1: c.y + (hs ? 12 + HOSTS_SIZE * 0.25 : 0) },
  };
}

/**
 * Nodes on the cluster's ring for `specs`, which the caller has already sorted
 * (role, then id). With more than MAX_NODES the caller passes MAX_NODES specs,
 * the last one being the "+n more" marker.
 */
export function nodeLayout(c: ClusterGeom, specs: NodeSpec[]): NodeGeom[] {
  const list = specs.slice(0, MAX_NODES);
  const pattern = PATTERNS[list.length] ?? [];
  return list.map((spec, i) => {
    const angle = pattern[i] * c.facing;
    const rad = (angle * Math.PI) / 180;
    const x = c.x + c.r * Math.cos(rad);
    const y = c.y + c.r * Math.sin(rad);
    const cos = Math.cos(rad);
    const up = Math.sin(rad) < 0;
    const vertical = Math.abs(cos) < 0.2; // top or bottom node
    const sats = Math.min(3, Math.max(0, spec.subagents));
    const more = Math.max(0, spec.subagents - 3);
    const satellites: { x: number; y: number }[] = [];
    for (let k = 0; k < sats; k++) {
      if (vertical) satellites.push({ x: x + 15 + k * 9, y: y + (k - 1) * (up ? -3 : 3) });
      else {
        const dir = cos > 0 ? 1 : -1;
        satellites.push({ x: x + dir * (k - 1) * 10, y: y + (up ? -1 : 1) * (13 + (k === 1 ? 2 : 0)) });
      }
    }
    const text0 = spec.label + (more ? ` +${more}` : '');
    let anchor: Anchor;
    let lx: number;
    let ly: number;
    let max: number;
    if (vertical) {
      anchor = 'middle';
      lx = x;
      ly = up ? y - NODE_R - 8 : y + NODE_R + 15;
      max = 2 * c.hw - 8;
    } else {
      anchor = cos > 0 ? 'start' : 'end';
      const off = NODE_R + 6;
      lx = cos > 0 ? x + off : x - off;
      ly = y + 4;
      max = c.hw - Math.abs(lx - c.x) - 3;
    }
    const text = fitText(text0, max, LABEL_SIZE, 'sans');
    const w = textWidth(text, LABEL_SIZE, 'sans');
    const bx0 = anchor === 'start' ? lx : anchor === 'end' ? lx - w : lx - w / 2;
    return {
      x,
      y,
      angle,
      label: { x: lx, y: ly, anchor, text, box: { x0: bx0, x1: bx0 + w, y0: ly - LABEL_SIZE * 0.8, y1: ly + LABEL_SIZE * 0.25 } },
      satellites,
      more,
    };
  });
}

// ---- tethers ------------------------------------------------------------

const r1 = (v: number) => Math.round(v * 10) / 10;

/** A curved path from a node's edge to the edge of the YOU beacon. */
export function tetherPath(nx: number, ny: number, b: { x: number; y: number; r: number }, nodeR = NODE_R + 2): string {
  const dx = b.x - nx;
  const dy = b.y - ny;
  const len = Math.hypot(dx, dy) || 1;
  // Bow to one side, consistently, by 16% of the length.
  const px = -dy / len;
  const py = dx / len;
  const bow = Math.min(90, len * 0.16) * (nx < b.x ? 1 : -1);
  const cx = (nx + b.x) / 2 + px * bow;
  const cy = (ny + b.y) / 2 + py * bow;
  const toward = (fx: number, fy: number, tx: number, ty: number, d: number) => {
    const l = Math.hypot(tx - fx, ty - fy) || 1;
    return [fx + ((tx - fx) / l) * d, fy + ((ty - fy) / l) * d];
  };
  const [sx, sy] = toward(nx, ny, cx, cy, nodeR);
  const [ex, ey] = toward(b.x, b.y, cx, cy, b.r + 5);
  return `M${r1(sx)} ${r1(sy)}Q${r1(cx)} ${r1(cy)} ${r1(ex)} ${r1(ey)}`;
}

/** Guide rings around the beacon, as in the mock-up: concentric ellipses that stay inside the map. */
export function guideRings(l: MapLayout): { rx: number; ry: number }[] {
  const ax = Math.min(l.beacon.x, l.width - l.beacon.x) - 4;
  const ay = Math.min(l.beacon.y, l.height - l.beacon.y) - 4;
  // Never flatter than 0.62:1; a very flat map lets its outer ring run off the top and bottom, as the mock-up's do.
  const ry = Math.max(ay, ax * 0.62);
  return [0.34, 0.66, 0.98].map((f) => ({ rx: Math.round(ax * f), ry: Math.round(ry * f) }));
}
