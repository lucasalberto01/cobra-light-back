import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * O painel é público somente leitura. Apenas duas ações exigem administrador:
 * POST /api/collect e PUT /api/settings.
 *
 * - Com ADMIN_TOKEN definido: exige `Authorization: Bearer <token>` (ou X-Admin-Token).
 * - Sem ADMIN_TOKEN: libera apenas requisições locais (loopback) para desenvolvimento.
 */
export function getAdminToken(): string {
  return (process.env.ADMIN_TOKEN ?? '').trim();
}

export function extractToken(req: Pick<Request, 'headers'>): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim() || null;
  const direct = req.headers['x-admin-token'];
  return typeof direct === 'string' && direct.trim() ? direct.trim() : null;
}

export function tokenMatches(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function isAdmin(req: Request): boolean {
  const expected = getAdminToken();
  if (expected) return tokenMatches(extractToken(req), expected);
  const address = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
  return address === '127.0.0.1' || address === '::1';
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (isAdmin(req)) {
    next();
    return;
  }
  const configured = Boolean(getAdminToken());
  res.status(401).json({
    error: configured
      ? 'Token de administração inválido ou ausente.'
      : 'Administração bloqueada. Configure ADMIN_TOKEN no backend para liberar ações administrativas.',
  });
}
