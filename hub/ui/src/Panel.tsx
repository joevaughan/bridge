// Right column: Needs you (large cards), Your turn (compact cards), Working (rows).
import type { Session } from './types';
import { projectColour } from './colour';
import { attachCommand, cardDomId, elapsedSince, headline, rowWhat, who } from './model';
import { CopyHint, DismissButton } from './controls';

interface Common {
  now: number;
  hoverId: string | null;
  onHover: (id: string | null) => void;
}

function linkProps(s: Session, c: Common) {
  return {
    id: cardDomId(s.id),
    tabIndex: 0,
    'data-nav': '',
    'data-sid': s.id,
    onMouseEnter: () => c.onHover(s.id),
    onMouseLeave: () => c.onHover(null),
    onFocusIn: () => c.onHover(s.id),
    onFocusOut: (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (!to || !(e.currentTarget as HTMLElement).contains(to)) c.onHover(null);
    },
  };
}

function Dot({ s }: { s: Session }) {
  return <i class="pdot" aria-hidden="true" style={{ '--pc': projectColour(s.colour) }} />;
}

function Meta({ s, pill, pillClass, extra }: { s: Session; pill: string; pillClass: string; extra?: preact.ComponentChildren }) {
  const text = who(s) + ' · ' + s.host;
  return (
    <div class="meta">
      <Dot s={s} />
      <span class="who" title={s.workspace_name ? `${text} (${s.workspace_name})` : text}>
        {text}
      </span>
      {extra}
      <span class={'pill ' + pillClass}>{pill}</span>
    </div>
  );
}

export function NeedsCard({ s, ...c }: { s: Session } & Common) {
  const cmd = attachCommand(s);
  const permission = s.status === 'needs_permission';
  const options = s.need_options ?? [];
  const sub = [s.title && s.title !== s.detail ? s.title : '', s.subagents > 0 ? `${s.subagents} subagent${s.subagents > 1 ? 's' : ''} running` : '']
    .filter(Boolean)
    .join(' · ');
  return (
    <article class={'card blocking' + (c.hoverId === s.id ? ' linked' : '')} aria-label={`Blocking: ${who(s)} on ${s.host}`} {...linkProps(s, c)}>
      <Meta s={s} pill={'blocking · ' + elapsedSince(s.status_since, c.now)} pillClass="amber" />
      <h3 class="headline">{headline(s)}</h3>
      {s.detail && s.detail !== headline(s) && <p class={'detail' + (permission ? ' code' : '')}>{s.detail}</p>}
      {options.length > 0 && (
        <div class="options">
          <p class="options-note">Answer in the terminal</p>
          <ul class="chips" aria-label="Options offered">
            {options.map((o, i) => (
              <li key={i} class="opt">
                {o}
              </li>
            ))}
          </ul>
        </div>
      )}
      {sub && <p class="sub">{sub}</p>}
      <div class="foot">
        {cmd ? <CopyHint cmd={cmd} /> : <span class="foot-note">{`Answer in its terminal on ${s.host}`}</span>}
        <DismissButton id={s.id} who={who(s)} host={s.host} />
      </div>
    </article>
  );
}

export function TurnCard({ s, ...c }: { s: Session } & Common) {
  const cmd = attachCommand(s);
  return (
    <article class={'card turn' + (c.hoverId === s.id ? ' linked' : '')} aria-label={`Finished: ${who(s)} on ${s.host}`} {...linkProps(s, c)}>
      <Meta
        s={s}
        pill={'finished · ' + elapsedSince(s.status_since, c.now)}
        pillClass="calm"
        extra={s.idle ? <span class="idle-tag">idle</span> : undefined}
      />
      <div class="turn-body">
        <p class="detail turn-detail">{s.detail || s.last_prompt || 'Finished.'}</p>
        {!cmd && <DismissButton id={s.id} who={who(s)} host={s.host} />}
      </div>
      {cmd && (
        <div class="foot">
          <CopyHint cmd={cmd} />
          <DismissButton id={s.id} who={who(s)} host={s.host} />
        </div>
      )}
    </article>
  );
}

export function WorkRow({ s, ...c }: { s: Session } & Common) {
  const what = rowWhat(s);
  const label = s.stale ? 'stale' : s.status === 'ready' ? 'ready' : 'working';
  const since = s.stale ? s.last_event_at : s.status_since;
  const agents = s.status === 'working' && !s.stale && s.subagents > 0 ? ` · +${s.subagents} agent${s.subagents > 1 ? 's' : ''}` : '';
  return (
    <li class={'row ' + label + (c.hoverId === s.id ? ' linked' : '')} {...linkProps(s, c)}>
      <Dot s={s} />
      <span class="who" title={who(s)}>
        {who(s)}
      </span>
      <span class="what" title={what}>
        <span class="host">{s.host}</span>
        {what}
      </span>
      <span class="state">
        {label} {elapsedSince(since, c.now)}
        {agents}
      </span>
      <DismissButton id={s.id} who={who(s)} host={s.host} />
    </li>
  );
}
