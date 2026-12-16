import { describe, expect, it } from 'vitest';
import { cardAction, drawerAction, outsideClickCloses } from './drawerkeys';

describe('card keys', () => {
  it('J K C as before, T terminal, R transcript, either case', () => {
    expect(['j', 'k', 'c', 't', 'r', 'T', 'R'].map((key) => cardAction({ key }, false))).toEqual(['next', 'prev', 'copy', 'terminal', 'transcript', 'terminal', 'transcript']);
    expect(cardAction({ key: 'x' }, false)).toBeNull();
  });
  it('do nothing with a modifier (Ctrl+R reloads, Ctrl+T opens a tab)', () => {
    expect(cardAction({ key: 'r', ctrlKey: true }, false)).toBeNull();
    expect(cardAction({ key: 't', metaKey: true }, false)).toBeNull();
    expect(cardAction({ key: 'j', altKey: true }, false)).toBeNull();
  });
  it('do nothing while a drawer is open', () => {
    expect(['j', 'k', 'c', 't', 'r'].map((key) => cardAction({ key }, true))).toEqual([null, null, null, null, null]);
  });
});

describe('drawer keys', () => {
  it('Esc closes the transcript and a watching terminal', () => {
    expect(drawerAction({ key: 'Escape' }, 'transcript', false)).toBe('close');
    expect(drawerAction({ key: 'Escape' }, 'terminal', false)).toBe('close');
  });
  it('Esc belongs to the session while the terminal has the keys', () => {
    expect(drawerAction({ key: 'Escape' }, 'terminal', true)).toBeNull();
    expect(outsideClickCloses('terminal', true)).toBe(false);
    expect(outsideClickCloses('terminal', false)).toBe(true);
    expect(outsideClickCloses('transcript', false)).toBe(true);
  });
  it('other keys and modified Esc do nothing', () => {
    expect(drawerAction({ key: 'q' }, 'transcript', false)).toBeNull();
    expect(drawerAction({ key: 'Escape', ctrlKey: true }, 'transcript', false)).toBeNull();
  });
});
