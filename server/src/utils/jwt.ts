import jwt from 'jsonwebtoken';
import { config } from '../config/index';
import { Response } from 'express';

/** `v` is the user's tokenVersion; logout bumps it to revoke old tokens. */
export const generateToken = (userId: string, version = 0): string => {
  return jwt.sign({ id: userId, v: version }, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn,
  } as jwt.SignOptions);
};

export const verifyToken = (token: string): { id: string; v: number } | null => {
  try {
    const decoded = jwt.verify(token, config.jwt.secret) as { id: string; v?: number };
    // Tokens issued before revocation existed carry no version: treat as 0.
    return { id: decoded.id, v: typeof decoded.v === 'number' ? decoded.v : 0 };
  } catch {
    return null;
  }
};

export const setTokenCookie = (res: Response, token: string): void => {
  const isProduction = config.nodeEnv === 'production';

  res.cookie('token', token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'strict' : 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    path: '/',
  });
};

export const clearTokenCookie = (res: Response): void => {
  const isProduction = config.nodeEnv === 'production';
  res.cookie('token', '', {
    httpOnly: true,
    secure: isProduction,
    // Must match setTokenCookie's sameSite or a stale token cookie can linger.
    sameSite: isProduction ? 'strict' : 'lax',
    maxAge: 0,
    path: '/',
  });
};