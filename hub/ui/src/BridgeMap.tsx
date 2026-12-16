// The live map: project clusters around the YOU beacon, one node per open
// session, amber tethers for what is waiting on you.
import { useMemo } from 'preact/hooks';
import type { Project, Session } from './types';
import { AMBER, GREEN, NEUTRAL, projectColour, quietTitleColour, titleColour } from './colour';
import {
  guideRings,
  mapLayout,
  MAX_NODES,
  NODE_R,
  nodeLayout,
  SAT_R,
  tetherPath,
  titleLayout,
  type ClusterGeom,
  type NodeGeom,
} from './layout';
import { cardDomId, projectName, waitingLine } from './model';
import { statusVisual } from './visual';

export interface MapProps {
  projects: Project[];
  sessions: Session[]; // open sessions only
  blocking: number;
  yourTurn: number;
  hoverId: string | null;
  onHover: (id: string | null) => void;
  onPick: (id: string) => void;
  offline: boolean;
}

interface ClusterModel {
  key: string;
  name: string;
  colour: string;
  geom: ClusterGeom;
  sessions: Session[];
  unsorted: boolean;
}

const bySortKey = (a: Session, b: Session) => (a.role || '').localeCompare(b.role || '') || a.id.localeCompare(b.id);

/** Which registry slot a session belongs to, or -1 for Unsorted. */
function slotOf(s: Session, projects: Project[]): number {
  if (s.project_id) {
    const i = projects.findIndex((p) => p.id === s.project_id);
    if (i >= 0) return i;
  }
  return -1;
}

interface PlacedNode {
  s: Session | null; // null for the "+n more" marker
  g: NodeGeom;
  colour: string;
  cluster: ClusterModel;
}

export function BridgeMap(p: MapProps) {
  const layout = useMemo(() => mapLayout(p.projects.length), [p.projects.length]);

  const clusters = useMemo<ClusterModel[]>(() => {
    const buckets = new Map<number, Session[]>();
    for (const s of p.sessions) {
      const k = slotOf(s, p.projects);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k)!.push(s);
    }
    const list: ClusterModel[] = p.projects.map((pr, i) => ({
      key: 'p:' + pr.id,
      name: pr.name,
      colour: projectColour(pr.colour),
      geom: layout.clusters[i],
      sessions: (buckets.get(i) ?? []).sort(bySortKey),
      unsorted: false,
    }));
    const loose = (buckets.get(-1) ?? []).sort((a, b) => (a.project || '').localeCompare(b.project || '') || bySortKey(a, b));
    if (loose.length) list.push({ key: 'unsorted', name: 'Unsorted', colour: NEUTRAL, geom: layout.unsorted, sessions: loose, unsorted: true });
    return list;
  }, [p.sessions, p.projects, layout]);

  const nodes = useMemo<PlacedNode[]>(() => {
    const out: PlacedNode[] = [];
    for (const c of clusters) {
      if (!c.sessions.length) continue;
      const shown = c.sessions.length > MAX_NODES ? c.sessions.slice(0, MAX_NODES - 1) : c.sessions;
      const specs = shown.map((s) => ({ label: c.unsorted ? s.project || 'session' : s.role || s.host || 'session', subagents: s.subagents }));
      if (shown.length < c.sessions.length) specs.push({ label: `+${c.sessions.length - shown.length} more`, subagents: 0 });
      nodeLayout(c.geom, specs).forEach((g, i) => out.push({ s: shown[i] ?? null, g, colour: c.colour, cluster: c }));
    }
    return out;
  }, [clusters]);

  const b = layout.beacon;
  const waiting = p.blocking + p.yourTurn > 0;
  const beaconColour = waiting ? AMBER : GREEN;
  const tethered = nodes.filter((n) => n.s && statusVisual(n.s).tether !== 'none');
  const dimT = tethered.filter((n) => statusVisual(n.s!).tether === 'dim');
  const brightT = tethered.filter((n) => statusVisual(n.s!).tether === 'bright');

  const nProjects = p.projects.length;
  const aria =
    `Map of ${nProjects ? nProjects + ' project' + (nProjects === 1 ? '' : 's') : 'unregistered sessions'} and ${p.sessions.length} open session${p.sessions.length === 1 ? '' : 's'}. ` +
    (waiting ? `${p.blocking} blocking and ${p.yourTurn} finished session${p.yourTurn === 1 ? ' is' : 's are'} tethered to you.` : 'Nothing is waiting on you.');

  return (
    <svg
      class={'map-svg' + (p.offline ? ' offline' : '')}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      role="img"
      aria-label={aria}
      preserveAspectRatio="xMidYMid meet"
    >
      <defs>
        <radialGradient id="ring-fade">
          <stop offset="0.55" stop-color="#fff" />
          <stop offset="1" stop-color="#fff" stop-opacity="0" />
        </radialGradient>
        <mask id="ring-mask" maskContentUnits="userSpaceOnUse">
          <rect x="0" y="0" width={layout.width} height={layout.height} fill="url(#ring-fade)" />
        </mask>
        <radialGradient id="beacon-glow">
          <stop offset="0" stop-color={beaconColour} stop-opacity="0.22" />
          <stop offset="1" stop-color={beaconColour} stop-opacity="0" />
        </radialGradient>
      </defs>
      <g fill="none" stroke="#1A2447" mask="url(#ring-mask)" aria-hidden="true">
        {guideRings(layout).map((g, i) => (
          <ellipse key={i} cx={b.x} cy={b.y} rx={g.rx} ry={g.ry} />
        ))}
      </g>

      {/* Discs and rings */}
      <g aria-hidden="true">
        {clusters.map((c) => {
          const quiet = c.sessions.length === 0;
          return (
            <g key={c.key} class={quiet ? 'cl quiet' : 'cl'}>
              <circle cx={c.geom.x} cy={c.geom.y} r={c.geom.r} fill={c.colour} fill-opacity={quiet ? 0.035 : 0.1} />
              <circle
                cx={c.geom.x}
                cy={c.geom.y}
                r={c.geom.r}
                fill="none"
                stroke={c.colour}
                stroke-opacity={quiet ? 0.28 : 0.55}
                stroke-dasharray="2 6"
              />
            </g>
          );
        })}
      </g>

      {/* Tethers: dim ones first, bright on top */}
      <g aria-hidden="true">
        {dimT.map((n) => (
          <path
            key={'t' + n.s!.id}
            class={'tether dim' + (p.hoverId === n.s!.id ? ' hot' : '')}
            d={tetherPath(n.g.x, n.g.y, b)}
            fill="none"
            stroke={AMBER}
            stroke-opacity={p.hoverId === n.s!.id ? 0.8 : 0.42}
            stroke-width={p.hoverId === n.s!.id ? 1.8 : 1.25}
            stroke-dasharray="3 6"
            stroke-linecap="round"
          />
        ))}
        {brightT.map((n) => (
          <g key={'t' + n.s!.id}>
            <path d={tetherPath(n.g.x, n.g.y, b)} fill="none" stroke={AMBER} stroke-opacity="0.16" stroke-width="7" stroke-linecap="round" />
            <path
              class="tether bright flow"
              d={tetherPath(n.g.x, n.g.y, b)}
              fill="none"
              stroke={AMBER}
              stroke-width={p.hoverId === n.s!.id ? 3 : 2.25}
              stroke-dasharray="5 5"
              stroke-linecap="round"
            />
          </g>
        ))}
      </g>

      {/* Titles */}
      <g aria-hidden="true">
        {clusters.map((c) => {
          const quiet = c.sessions.length === 0;
          const hosts = [...new Set(c.sessions.map((s) => s.host))].sort().join(', ');
          const t = titleLayout(c.geom, c.name, quiet ? (c.unsorted ? '' : 'quiet') : hosts);
          return (
            <g key={c.key}>
              <text class="m-title" x={t.name.x} y={t.name.y} text-anchor="middle" fill={quiet ? quietTitleColour(c.colour) : titleColour(c.colour)}>
                {t.name.text}
              </text>
              {t.hosts.text && (
                <text class="m-hosts" x={t.hosts.x} y={t.hosts.y} text-anchor="middle" fill="#8E9ABF">
                  {t.hosts.text}
                </text>
              )}
            </g>
          );
        })}
      </g>

      {/* Nodes */}
      <g>
        {nodes.map((n) => (n.s ? <Node key={n.s.id} n={n} s={n.s} hot={p.hoverId === n.s.id} onHover={p.onHover} onPick={p.onPick} /> : <MoreMarker key={'more' + n.cluster.key} n={n} />))}
      </g>

      {/* YOU */}
      <g aria-hidden="true" class={'beacon' + (waiting ? ' waiting' : ' clear')}>
        <circle cx={b.x} cy={b.y} r={b.r * 2.1} fill="url(#beacon-glow)" />
        {p.blocking > 0 && <circle class="halo" cx={b.x} cy={b.y} r={b.r} fill="none" stroke={AMBER} stroke-width="2" />}
        <circle cx={b.x} cy={b.y} r={b.r} fill="#131B36" stroke={beaconColour} stroke-width="2.5" />
        <text class="m-you" x={b.x} y={b.y + 5} text-anchor="middle" fill={waiting ? '#FDE68A' : '#6EE7B7'}>
          YOU
        </text>
        <text class="m-line" x={b.x} y={b.lineY} text-anchor="middle" fill={waiting ? '#E6EAF5' : '#6EE7B7'}>
          {waitingLine(p.blocking, p.yourTurn)}
        </text>
      </g>
    </svg>
  );
}

function Node({ n, s, hot, onHover, onPick }: { n: PlacedNode; s: Session; hot: boolean; onHover: (id: string | null) => void; onPick: (id: string) => void }) {
  const v = statusVisual(s);
  const g = n.g;
  const amber = v.fill === 'amber';
  const colour = amber ? AMBER : n.colour;
  const r = amber ? NODE_R + 1 : v.shape === 'ring' ? NODE_R - 1 : NODE_R;
  const label = `${n.cluster.unsorted ? s.project || 'session' : projectName(s)}, ${s.role ? s.role + ' on ' : ''}${s.host}: ${v.word}` +
    (s.subagents > 0 ? `, ${s.subagents} subagent${s.subagents === 1 ? '' : 's'}` : '');
  return (
    <a
      class={'node' + (hot ? ' hot' : '') + (v.opacity < 1 ? ' stale' : '')}
      href={'#' + cardDomId(s.id)}
      aria-label={label}
      data-sid={s.id}
      onMouseEnter={() => onHover(s.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(s.id)}
      onBlur={() => onHover(null)}
      onClick={(e) => {
        e.preventDefault();
        onPick(s.id);
      }}
    >
      <title>{label}</title>
      {/* generous hit area */}
      <circle cx={g.x} cy={g.y} r={16} fill="#000" fill-opacity="0" />
      <circle class="node-halo" cx={g.x} cy={g.y} r={r + 6} fill="none" stroke="#E6EAF5" stroke-width="1.5" />
      {/* Half opacity applies to the marks only; the label keeps full contrast. */}
      <g opacity={v.opacity}>
        {g.satellites.map((st, i) => (
          <g key={i}>
            <line x1={g.x} y1={g.y} x2={st.x} y2={st.y} stroke={n.colour} stroke-opacity="0.55" />
            <circle cx={st.x} cy={st.y} r={SAT_R} fill={n.colour} />
          </g>
        ))}
        {v.motion === 'ping' && <circle class="ping" cx={g.x} cy={g.y} r={r} fill="none" stroke={AMBER} stroke-width="2" />}
        {v.shape === 'filled' ? (
          <circle class={v.motion === 'breathe' ? 'work' : undefined} cx={g.x} cy={g.y} r={r} fill={colour} />
        ) : (
          <circle cx={g.x} cy={g.y} r={r} fill="#0A0F1E" stroke={colour} stroke-width="2" />
        )}
      </g>
      <text class={'m-label' + (amber ? ' amber' : '')} x={g.label.x} y={g.label.y} text-anchor={g.label.anchor}>
        {g.label.text}
      </text>
    </a>
  );
}

function MoreMarker({ n }: { n: PlacedNode }) {
  const g = n.g;
  return (
    <g aria-hidden="true">
      <circle cx={g.x} cy={g.y} r={NODE_R - 2} fill="none" stroke={n.colour} stroke-opacity="0.7" stroke-dasharray="2 2" />
      <text class="m-label" x={g.label.x} y={g.label.y} text-anchor={g.label.anchor}>
        {g.label.text}
      </text>
    </g>
  );
}
