import { describe, expect, it } from 'vitest';
import {
  ATTACH_EMPTY,
  attachIds,
  attachReady,
  attachStep,
  attachWait,
  fileName,
  MAX_BYTES,
  middle,
  parseSent,
  parseUploaded,
  pastedName,
  receivedWords,
  sentWords,
  setAttachLineMax,
  attachLineMax,
  sizeWords,
  textBudget,
  uploadFailure,
  viewOf,
  type AttachState,
  type NewFile,
} from './attach';
import { promptProblem, launchBody, promptBody } from './steer';
import { answerBody } from './reports';

const F = (key: string, size = 1000, name = key + '.png'): NewFile => ({ key, name, size, type: 'image/png' });
const up = (id: string) => ({ id, name: 'x', size: 1, type: 'image/png', image: true });

describe('the chips', () => {
  it('add, progress, done, fail, retry, remove, clear', () => {
    let s: AttachState = attachStep(ATTACH_EMPTY, { t: 'add', files: [F('a', 1000), F('b', 500)] });
    expect(s.chips.map((c) => [c.key, c.status, c.loaded])).toEqual([
      ['a', 'uploading', 0],
      ['b', 'uploading', 0],
    ]);
    expect(attachReady(s.chips)).toBe(false);
    expect(attachWait(s.chips)).toBe('Waiting for the attachments to upload.');
    s = attachStep(s, { t: 'progress', key: 'a', loaded: 400 });
    s = attachStep(s, { t: 'progress', key: 'a', loaded: 5000 });
    expect(s.chips[0].loaded).toBe(1000);
    s = attachStep(s, { t: 'done', key: 'a', up: up('id-a') });
    s = attachStep(s, { t: 'fail', key: 'b', why: 'The hub\'s store is full.' });
    expect(s.chips.map((c) => c.status)).toEqual(['done', 'failed']);
    expect(attachReady(s.chips)).toBe(false);
    expect(attachWait(s.chips)).toMatch(/retry it or remove it/);
    expect(attachIds(s.chips)).toEqual(['id-a']);
    s = attachStep(s, { t: 'retry', key: 'b' });
    expect(s.chips[1]).toMatchObject({ status: 'uploading', loaded: 0, why: '' });
    // Progress after done or for a chip not uploading changes nothing.
    s = attachStep(s, { t: 'progress', key: 'a', loaded: 1 });
    expect(s.chips[0].loaded).toBe(1000);
    s = attachStep(s, { t: 'remove', key: 'b' });
    expect(s.chips.map((c) => c.key)).toEqual(['a']);
    expect(attachReady(s.chips)).toBe(true);
    expect(attachStep(s, { t: 'clear' })).toEqual(ATTACH_EMPTY);
    expect(attachReady([])).toBe(true);
  });
  it('at most 5, and none over 100 MB: refused in place with one sentence', () => {
    let s = attachStep(ATTACH_EMPTY, { t: 'add', files: [F('a'), F('b'), F('c'), F('d')] });
    s = attachStep(s, { t: 'add', files: [F('e'), F('f')] });
    expect(s.chips).toHaveLength(5);
    expect(s.refused).toBe('One file was left out: at most 5 a message.');
    s = attachStep(ATTACH_EMPTY, { t: 'add', files: [F('big', MAX_BYTES + 1, 'video.mov'), F('ok', MAX_BYTES)] });
    expect(s.chips.map((c) => c.key)).toEqual(['ok']);
    expect(s.refused).toBe('Not attached, over 100 MB (the most for one file): video.mov.');
    // A name keeps its case, whatever it starts with.
    expect(attachStep(ATTACH_EMPTY, { t: 'add', files: [F('x', MAX_BYTES + 1, 'big1.bin')] }).refused).toContain('big1.bin');
    s = attachStep(ATTACH_EMPTY, { t: 'add', files: [F('1', MAX_BYTES + 1), F('2', MAX_BYTES + 2), F('3'), F('4'), F('5'), F('6'), F('7'), F('8')] });
    expect(s.refused).toBe('Not attached: 2 files are over 100 MB, the most for one file; and one file was left out: at most 5 a message.');
    // A refusal clears with the next action that removes or adds.
    expect(attachStep(s, { t: 'remove', key: '3' }).refused).toBe('');
  });
  it('upload failures in words', () => {
    expect(uploadFailure(413, { error: 'too_large' })).toMatch(/Too large/);
    expect(uploadFailure(507, { error: 'store_full' })).toBe("The hub's store is full.");
    expect(uploadFailure(0, null)).toBe('The network failed during the upload.');
    expect(uploadFailure(400, { error: 'bad_name' })).toBe('The hub refused it (bad_name).');
    expect(uploadFailure(500, null)).toBe('The hub refused it (500).');
  });
});

describe('names and sizes', () => {
  const d = new Date(2026, 11, 19, 9, 5, 7);
  it('a pasted image gets pasted-hhmmss', () => {
    expect(pastedName('image/png', d)).toBe('pasted-090507.png');
    expect(pastedName('image/jpeg', d)).toBe('pasted-090507.jpg');
    expect(fileName('', 'image/png', d, true)).toBe('pasted-090507.png');
    expect(fileName('image.png', 'image/png', d, true)).toBe('pasted-090507.png');
    expect(fileName('image.png', 'image/png', d, false)).toBe('image.png');
    expect(fileName('report.pdf', 'application/pdf', d, true)).toBe('report.pdf');
  });
  it('sizes and the middle of long names', () => {
    expect(sizeWords(900)).toBe('900 B');
    expect(sizeWords(2048)).toBe('2 KB');
    expect(sizeWords(3.4 * 1024 * 1024)).toBe('3.4 MB');
    expect(sizeWords(42 * 1024 * 1024)).toBe('42 MB');
    expect(middle('short.pdf')).toBe('short.pdf');
    const m = middle('a-very-long-file-name-for-the-quarterly-report.pdf', 28);
    expect(m.length).toBe(28);
    expect(m.endsWith('-report.pdf')).toBe(true);
    expect(m).toContain('…');
  });
});

describe('the text budget', () => {
  it('the limit less the hub line when anything is attached', () => {
    setAttachLineMax(undefined);
    expect(attachLineMax()).toBe(400);
    expect(textBudget(7974, 0)).toBe(7974);
    expect(textBudget(7974, 2)).toBe(7574);
    setAttachLineMax(350);
    expect(textBudget(8000, 1)).toBe(7650);
    setAttachLineMax('x');
    expect(attachLineMax()).toBe(400);
  });
  it('a prompt, an answer and a launch may be empty with attachments', () => {
    expect(promptProblem('', 0)).toBe('Write at least two characters.');
    expect(promptProblem('', 1)).toBeNull();
    expect(promptProblem('x'.repeat(7700), 1, 7600)).toMatch(/the most is 7,600 with attachments/);
    expect(promptBody('', false, ['a'])).toEqual({ text: '', clear: false, attachments: ['a'] });
    expect(promptBody('hi')).toEqual({ text: 'hi', clear: false });
    expect(answerBody(null, '', 0)).toBeNull();
    expect(answerBody(null, '', 2)).toEqual({ option: null, text: null });
    expect(answerBody(null, 'x'.repeat(5000), 1, 3600)?.text?.length).toBe(3600);
    expect(launchBody({ host: 'pyra', cwd: '/x', mode: 'default', project: null, role: '', prompt: '' }, ['a', 'b'])).toMatchObject({ prompt: null, attachments: ['a', 'b'] });
    expect(launchBody({ host: 'pyra', cwd: '/x', mode: 'default', project: null, role: '', prompt: '' })).not.toHaveProperty('attachments');
  });
});

describe('after sending', () => {
  it('received wording', () => {
    expect(sentWords(1, 0)).toBe('Sent with 1 attachment');
    expect(sentWords(3, 0)).toBe('Sent with 3 attachments');
    expect(sentWords(3, 1)).toBe('Sent with 3 attachments · 1 of 3 received');
    expect(sentWords(2, 2)).toBe('Sent with 2 attachments · received');
    expect(receivedWords(null, () => '')).toBe('');
    expect(receivedWords('2026-12-19T14:02:00Z', () => '14:02')).toBe('received by the session · 14:02');
  });
  it('an image the browser could not draw is shown as a file', () => {
    expect(viewOf({ id: 'a', image: true }, new Set())).toBe('image');
    expect(viewOf({ id: 'a', image: true }, new Set(['a']))).toBe('file');
    expect(viewOf({ id: 'b', image: false }, new Set())).toBe('file');
  });
  it("the hub's shapes", () => {
    expect(parseUploaded({ attachment: { id: 'a1', name: 'x.png', size: 3, type: 'image/png', sha256: 'h', image: true } })).toEqual({ id: 'a1', name: 'x.png', size: 3, type: 'image/png', image: true });
    expect(parseUploaded({ id: 'a1' })).toBeNull();
    expect(parseSent([{ id: 'a', name: 'n', size: 2, type: 't', image: false, fetched_at: null }, { id: 'b', name: 'm', size: 1, type: 'image/png', image: true, fetched_at: 'T' }, { nope: 1 }])).toEqual([
      { id: 'a', name: 'n', size: 2, type: 't', image: false, fetched_at: null },
      { id: 'b', name: 'm', size: 1, type: 'image/png', image: true, fetched_at: 'T' },
    ]);
    expect(parseSent(undefined)).toEqual([]);
  });
});
