// Keyboard rules for the cards and the drawer (docs/PHASE1.md section 13). Pure.

export type DrawerKind = 'terminal' | 'transcript' | 'report' | 'launch' | 'controller';

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** An IME is composing: its Escape cancels the composition, not the drawer. */
  isComposing?: boolean;
}

const plain = (e: KeyLike) => !e.ctrlKey && !e.metaKey && !e.altKey;

/**
 * What a key does on the screen behind the drawer: J / K move, C copies, T opens the
 * focused card's terminal, R its transcript. Nothing while a drawer is open.
 */
export type CardAction = 'next' | 'prev' | 'copy' | 'terminal' | 'transcript' | null;

export function cardAction(e: KeyLike, drawerOpen: boolean): CardAction {
  if (drawerOpen || !plain(e)) return null;
  switch (e.key.toLowerCase()) {
    case 'j':
      return 'next';
    case 'k':
      return 'prev';
    case 'c':
      return 'copy';
    case 't':
      return 'terminal';
    case 'r':
      return 'transcript';
    default:
      return null;
  }
}

/** Inside the drawer: Esc closes it, except while the terminal has the keys (Esc is then the session's). */
export function drawerAction(e: KeyLike, kind: DrawerKind, holdsKeys: boolean): 'close' | null {
  if (e.key !== 'Escape' || !plain(e) || e.isComposing) return null;
  if (kind === 'terminal' && holdsKeys) return null;
  return 'close';
}

/** Clicking the strip of map beside the drawer closes it under the same rule as Esc. */
export function outsideClickCloses(kind: DrawerKind, holdsKeys: boolean): boolean {
  return !(kind === 'terminal' && holdsKeys);
}
