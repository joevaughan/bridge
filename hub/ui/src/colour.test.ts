import { describe, expect, it } from 'vitest';
import { contrast, GROUND, PANEL, CARD, quietTitleColour, readable, titleColour } from './colour';

// Every text colour used by style.css and the map, against the surfaces it sits on.
const TEXT = { text: '#E6EAF5', text2: '#B4BEDB', muted: '#8E9ABF', label: '#C9D1E8', amberText: '#FDE68A', amberMeta: '#D9B95A', green: '#34D399', red: '#FCA5A5' };

describe('palette contrast', () => {
  it.each(Object.entries(TEXT))('%s is at least 4.5:1 on ground, panel and card', (_k, c) => {
    for (const bg of [GROUND, PANEL, CARD]) expect(contrast(c, bg)).toBeGreaterThanOrEqual(4.5);
  });
  it('amber text is readable on the amber chip ground', () => {
    expect(contrast('#FDE68A', '#2A2110')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#0A0F1E', '#FBBF24')).toBeGreaterThanOrEqual(4.5);
  });
  it('derived cluster title colours stay readable for dark and odd registry colours', () => {
    for (const c of ['#B197FC', '#000080', '#333333', '#FF0000', '#A3E635', 'nonsense', '#0A0F1E']) {
      expect(contrast(titleColour(c), GROUND)).toBeGreaterThanOrEqual(7);
      expect(contrast(quietTitleColour(c), GROUND)).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('readable() leaves an already readable colour alone', () => {
    expect(readable('#E6EAF5')).toBe('#E6EAF5');
  });
});
