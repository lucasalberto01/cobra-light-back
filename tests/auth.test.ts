import { afterEach, describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { extractToken, isAdmin, tokenMatches } from '../server/auth';

const original = process.env.ADMIN_TOKEN;
afterEach(() => {
  if (original === undefined) delete process.env.ADMIN_TOKEN;
  else process.env.ADMIN_TOKEN = original;
});

const req = (headers: Record<string, string> = {}, remoteAddress = '203.0.113.5') =>
  ({ headers, socket: { remoteAddress } }) as unknown as Request;

describe('token administrativo', () => {
  it('compara tokens sem aceitar valores vazios', () => {
    expect(tokenMatches('abc123', 'abc123')).toBe(true);
    expect(tokenMatches('abc123', 'abc124')).toBe(false);
    expect(tokenMatches(null, 'abc')).toBe(false);
    expect(tokenMatches('', '')).toBe(false);
  });

  it('extrai o token de Authorization Bearer ou X-Admin-Token', () => {
    expect(extractToken({ headers: { authorization: 'Bearer segredo' } })).toBe('segredo');
    expect(extractToken({ headers: { 'x-admin-token': ' direto ' } })).toBe('direto');
    expect(extractToken({ headers: {} })).toBeNull();
  });

  it('sem ADMIN_TOKEN só aceita loopback; com token exige o valor correto', () => {
    delete process.env.ADMIN_TOKEN;
    expect(isAdmin(req({}, '127.0.0.1'))).toBe(true);
    expect(isAdmin(req({}, '::ffff:127.0.0.1'))).toBe(true);
    expect(isAdmin(req({}, '203.0.113.5'))).toBe(false);

    process.env.ADMIN_TOKEN = 'token-secreto';
    expect(isAdmin(req({}, '127.0.0.1'))).toBe(false);
    expect(isAdmin(req({ authorization: 'Bearer errado' }))).toBe(false);
    expect(isAdmin(req({ authorization: 'Bearer token-secreto' }, '203.0.113.5'))).toBe(true);
  });
});
