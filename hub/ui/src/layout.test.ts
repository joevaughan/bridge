import { describe, expect, it } from 'vitest';
import {
  boxesOverlap,
  fitText,
  grid,
  LABEL_SIZE,
  mapLayout,
  MAX_NODES,
  NODE_R,
  nodeLayout,
  SAT_R,
  tetherPath,
  textWidth,
  titleLayout,
  type Box,
  type ClusterGeom,
} from './layout';

const inside = (b: Box, w: number, h: number) => b.x0 >= 0 && b.y0 >= 0 && b.x1 <= w && b.y1 <= h;
const contains = (outer: Box, b: Box) => b.x0 >= outer.x0 - 0.01 && b.y0 >= outer.y0 - 0.01 && b.x1 <= outer.x1 + 0.01 && b.y1 <= outer.y1 + 0.01;
const circleBox = (x: number, y: number, r: number): Box => ({ x0: x - r, y0: y - r, x1: x + r, y1: y + r });

const COUNTS = Array.from({ length: 14 }, (_, i) => i + 1);

describe('mapLayout', () => {
  it('is a pure function of the project count', () => {
    for (const n of [0, 1, 6, 14]) expect(mapLayout(n)).toEqual(mapLayout(n));
  });

  it.each([0, ...COUNTS])('gives every slot, Unsorted and the beacon disjoint footprints inside the viewBox (%i projects)', (n) => {
    const l = mapLayout(n);
    expect(l.clusters).toHaveLength(n);
    const all = [...l.clusters.map((c) => c.box), l.unsorted.box, l.beacon.box];
    for (const b of all) expect(inside(b, l.width, l.height)).toBe(true);
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        expect(boxesOverlap(all[i], all[j]), `boxes ${i} and ${j} overlap for ${n} projects`).toBe(false);
      }
    }
  });

  it.each(COUNTS)('keeps slot order in reading order, Unsorted last and below the beacon (%i projects)', (n) => {
    const l = mapLayout(n);
    expect(l.unsorted.y).toBeGreaterThan(l.beacon.y);
    // Slots run above the beacon first, then level with it, then below; Unsorted last.
    const band = [...l.clusters, l.unsorted].map((c) => Math.sign(c.y - l.beacon.y));
    expect([...band].sort((a, b) => a - b)).toEqual(band);
    // Within a row, left to right.
    const all = [...l.clusters, l.unsorted];
    for (let i = 1; i < all.length; i++) if (all[i].y === all[i - 1].y) expect(all[i].x).toBeGreaterThan(all[i - 1].x);
  });

  it('keeps the beacon centred horizontally and the map a sensible size', () => {
    for (const n of [0, ...COUNTS]) {
      const l = mapLayout(n);
      expect(l.beacon.x).toBe(l.width / 2);
      expect(l.height).toBeLessThan(1200);
      expect(l.height).toBeGreaterThan(200);
      expect(l.width / l.height).toBeGreaterThan(1.05);
    }
  });

  it('arranges cells as the mock-up: rows above and below YOU, flanking it from seven cells', () => {
    expect(grid(1)).toEqual({ cols: 3, top: [], flank: 0, bottom: [1] });
    expect(grid(6)).toEqual({ cols: 3, top: [3], flank: 0, bottom: [3] });
    expect(grid(8)).toEqual({ cols: 3, top: [3], flank: 2, bottom: [3] });
    expect(grid(9)).toEqual({ cols: 4, top: [4], flank: 2, bottom: [3] });
    expect(grid(15)).toEqual({ cols: 4, top: [3, 4], flank: 2, bottom: [3, 3] });
    for (let t = 1; t <= 15; t++) {
      const g = grid(t);
      expect([...g.top, g.flank, ...g.bottom].reduce((a, b) => a + b, 0)).toBe(t);
      for (const row of [...g.top, ...g.bottom]) expect(row).toBeLessThanOrEqual(g.cols);
    }
  });

  it('puts flank clusters level with YOU, one each side', () => {
    const l = mapLayout(7); // 8 cells: 3 above, 2 flanking, 3 below
    expect(l.clusters[3].y).toBe(l.beacon.y);
    expect(l.clusters[4].y).toBe(l.beacon.y);
    expect(l.clusters[3].x).toBeLessThan(l.beacon.x);
    expect(l.clusters[4].x).toBeGreaterThan(l.beacon.x);
  });

  it('places the only cluster below the beacon when there is no registry', () => {
    const l = mapLayout(0);
    expect(l.unsorted.y).toBeGreaterThan(l.beacon.y);
    expect(l.unsorted.x).toBe(l.beacon.x);
  });
});

const LONG_ROLES = ['documentation-writer', 'lead-dev', 'reviewer', 'tester', 'session', 'producer-and-mixer', 'x'];

function checkCluster(c: ClusterGeom, count: number, subagents: number, title: string, hosts: string, w: number, h: number) {
  const specs = Array.from({ length: count }, (_, i) => ({ label: LONG_ROLES[i % LONG_ROLES.length] + (i > 6 ? i : ''), subagents }));
  const nodes = nodeLayout(c, specs);
  const t = titleLayout(c, title, hosts);
  expect(nodes).toHaveLength(Math.min(count, MAX_NODES));
  expect(contains(c.box, t.box)).toBe(true);
  const shapes: Box[] = [];
  for (const nd of nodes) {
    const nb = circleBox(nd.x, nd.y, NODE_R + 1);
    expect(boxesOverlap(nd.label.box, t.box), `label "${nd.label.text}" hits the title`).toBe(false);
    expect(boxesOverlap(nb, t.box), 'node hits the title').toBe(false);
    expect(contains(c.box, nd.label.box), `label "${nd.label.text}" leaves its cluster`).toBe(true);
    expect(contains(c.box, nb)).toBe(true);
    expect(inside(nd.label.box, w, h)).toBe(true);
    for (const s of nd.satellites) {
      const sb = circleBox(s.x, s.y, SAT_R);
      expect(contains(c.box, sb)).toBe(true);
      expect(boxesOverlap(sb, t.box)).toBe(false);
      shapes.push(sb);
    }
    shapes.push(nd.label.box, nb);
  }
  // Labels collide with no other node, label or satellite of the same cluster.
  for (const nd of nodes) {
    const own = [nd.label.box, circleBox(nd.x, nd.y, NODE_R + 1), ...nd.satellites.map((s) => circleBox(s.x, s.y, SAT_R))];
    for (const other of shapes) {
      if (own.includes(other)) continue;
      expect(boxesOverlap(nd.label.box, other), `label "${nd.label.text}" collides in a ${count}-node cluster`).toBe(false);
    }
  }
}

describe('nodeLayout', () => {
  it.each(COUNTS)('keeps nodes, satellites and labels clear of the title and inside the cluster (%i projects)', (n) => {
    const l = mapLayout(n);
    for (const c of [...l.clusters, l.unsorted]) {
      for (let count = 1; count <= MAX_NODES + 2; count++) {
        for (const sub of [0, 2, 5]) {
          checkCluster(c, count, sub, 'Sparks & Shrapnel and Friends Forever', 'fyre, pyra, feng', l.width, l.height);
        }
      }
    }
  });

  it('is stable: the same specs give the same positions', () => {
    const c = mapLayout(6).clusters[2];
    const specs = [{ label: 'a', subagents: 0 }, { label: 'b', subagents: 4 }];
    expect(nodeLayout(c, specs)).toEqual(nodeLayout(c, specs));
  });

  it('turns nodes toward YOU: a single node sits on the side facing the beacon', () => {
    const l = mapLayout(5); // three above, three below
    const top = l.clusters[0];
    const bottom = l.clusters[4];
    expect(nodeLayout(top, [{ label: 'a', subagents: 0 }])[0].y).toBeGreaterThan(top.y);
    expect(nodeLayout(bottom, [{ label: 'a', subagents: 0 }])[0].y).toBeLessThan(bottom.y);
  });

  it('shows at most three satellites and counts the rest', () => {
    const c = mapLayout(3).clusters[0];
    const [nd] = nodeLayout(c, [{ label: 'lead', subagents: 5 }]);
    expect(nd.satellites).toHaveLength(3);
    expect(nd.more).toBe(2);
    expect(nd.label.text).toContain('+2');
  });
});

describe('text fitting', () => {
  it('cuts long text with an ellipsis to the width', () => {
    const s = fitText('a-very-long-role-name-indeed', 60, LABEL_SIZE);
    expect(s.endsWith('…')).toBe(true);
    expect(textWidth(s, LABEL_SIZE)).toBeLessThanOrEqual(60);
    expect(fitText('qa', 60, LABEL_SIZE)).toBe('qa');
  });
});

describe('tetherPath', () => {
  it('starts at the node edge and ends at the beacon edge with one curve', () => {
    const b = { x: 460, y: 300, r: 32 };
    const d = tetherPath(200, 150, b);
    const m = /^M([\d.]+) ([\d.]+)Q([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+)$/.exec(d);
    expect(m).not.toBeNull();
    const [, sx, sy, , , ex, ey] = (m as RegExpExecArray).map(Number);
    expect(Math.hypot(sx - 200, sy - 150)).toBeCloseTo(NODE_R + 2, 0);
    expect(Math.hypot(ex - b.x, ey - b.y)).toBeCloseTo(b.r + 5, 0);
  });
});
