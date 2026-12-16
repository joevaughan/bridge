import { describe, expect, it } from 'vitest';
import { GUARD_MS, guard, clearGuard, logoutTarget, loginUrl, memoryStore, readMe, sameSitePath } from './auth';
import { hostDots } from './model';

describe('loginUrl', () => {
  it('keeps path and query, encoded, and drops the hash', () => {
    expect(loginUrl({ pathname: '/', search: '' })).toBe('/auth/login?return=%2F');
    expect(loginUrl({ pathname: '/list/', search: '?a=1&b=x y' })).toBe('/auth/login?return=' + encodeURIComponent('/list/?a=1&b=x y'));
  });
  it('never produces an absolute URL from odd locations', () => {
    for (const pathname of ['//evil.example/x', 'https://evil.example/', '/\\evil.example', 'evil', '', '/a\nb']) {
      const u = loginUrl({ pathname, search: '' });
      const ret = decodeURIComponent(u.split('return=')[1]);
      expect(u.startsWith('/auth/login?return=')).toBe(true);
      expect(ret === '/' || (ret.startsWith('/') && !ret.startsWith('//') && !ret.includes('\\'))).toBe(true);
    }
    expect(loginUrl({ pathname: '//evil.example/x', search: '' })).toBe('/auth/login?return=%2F');
  });
  it('sameSitePath', () => {
    expect(sameSitePath('/a?b=1')).toBe('/a?b=1');
    for (const bad of ['//x', 'http://x', '\\x', '/a\\b', 'x', '']) expect(sameSitePath(bad)).toBe('/');
  });
});

describe('loop guard', () => {
  it('redirects once, then blocks within 30 s', () => {
    const st = memoryStore();
    expect(guard(st, 1000)).toBe('redirect');
    expect(guard(st, 1000 + GUARD_MS - 1)).toBe('blocked');
  });
  it('redirects again after 30 s', () => {
    const st = memoryStore();
    guard(st, 1000);
    expect(guard(st, 1000 + GUARD_MS)).toBe('redirect');
    expect(guard(st, 1000 + GUARD_MS + 5)).toBe('blocked');
  });
  it('is cleared by a good sign-in', () => {
    const st = memoryStore();
    guard(st, 1000);
    clearGuard(st);
    expect(guard(st, 2000)).toBe('redirect');
  });
  it('ignores junk and survives a storage that throws', () => {
    const junk = memoryStore();
    junk.setItem('bridge.signin.redirectAt', 'banana');
    expect(guard(junk, 5000)).toBe('redirect');
    const broken = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
      removeItem: () => { throw new Error('blocked'); },
    };
    expect(guard(broken, 1)).toBe('redirect');
    expect(() => clearGuard(broken)).not.toThrow();
  });
});

describe('readMe', () => {
  it('a person', () => {
    expect(readMe(200, { auth: 'oidc', user: { name: 'Joe Vaughan', username: 'joe', email: 'j@x' }, expires_at: 'x' })).toEqual({ kind: 'person', name: 'Joe Vaughan', username: 'joe' });
  });
  it('falls back to username, then email', () => {
    expect(readMe(200, { auth: 'oidc', user: { name: '', username: 'joe' } })).toMatchObject({ name: 'joe' });
    expect(readMe(200, { auth: 'oidc', user: { email: 'j@x.io' } })).toMatchObject({ name: 'j@x.io' });
    expect(readMe(200, { auth: 'oidc', user: {} })).toEqual({ kind: 'unknown' });
  });
  it('nothing new for auth none, host tokens and older hubs', () => {
    expect(readMe(200, { auth: 'none' })).toEqual({ kind: 'none' });
    expect(readMe(200, { auth: 'host', host: 'fyre' })).toEqual({ kind: 'none' });
    expect(readMe(404, { error: 'not found' })).toEqual({ kind: 'none' });
  });
  it('401 is unauthorized; other trouble decides nothing', () => {
    expect(readMe(401, { error: 'unauthorized', login: '/auth/login' })).toEqual({ kind: 'unauthorized' });
    expect(readMe(503, null)).toEqual({ kind: 'unknown' });
    expect(readMe(200, null)).toEqual({ kind: 'unknown' });
    expect(readMe(200, 'text')).toEqual({ kind: 'unknown' });
    expect(readMe(200, { auth: 'weird' })).toEqual({ kind: 'unknown' });
  });
});

describe('logoutTarget', () => {
  it('uses the hub redirect when it is a path or http(s) URL', () => {
    expect(logoutTarget({ ok: true, redirect: '/auth/signed-out' })).toBe('/auth/signed-out');
    expect(logoutTarget({ redirect: 'https://auth.example/end?x=1' })).toBe('https://auth.example/end?x=1');
  });
  it('falls back', () => {
    for (const b of [null, {}, { redirect: 5 }, { redirect: '//evil' }, { redirect: 'javascript:alert(1)' }, { redirect: '' }]) {
      expect(logoutTarget(b)).toBe('/auth/signed-out');
    }
  });
});

describe('shared token note on hosts', () => {
  const NOW = Date.parse('2026-01-01T12:00:00Z');
  const ago = (m: number) => new Date(NOW - m * 60000).toISOString();
  it('marks only shared hosts, tolerates a missing field', () => {
    const d = hostDots(
      [
        { host: 'fyre', last_seen: ago(1), last_kind: 'event', token: 'shared' },
        { host: 'pyra', last_seen: ago(1), last_kind: 'event', token: 'own' },
        { host: 'feng', last_seen: ago(1), last_kind: 'event' },
      ],
      [],
      NOW,
    );
    const by = Object.fromEntries(d.map((x) => [x.host, x.label]));
    expect(by.fyre).toContain('shared token');
    expect(by.pyra).not.toContain('shared');
    expect(by.feng).not.toContain('shared');
  });
});
