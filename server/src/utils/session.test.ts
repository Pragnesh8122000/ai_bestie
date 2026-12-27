import { beforeEach, describe, expect, it, vi } from 'vitest';

const users = new Map<string, { tokenVersion?: number }>();
vi.mock('../models/User', () => ({
  User: {
    findById: vi.fn((id: string) => ({
      select: () => ({ lean: async () => users.get(id) ?? null }),
    })),
    findByIdAndUpdate: vi.fn((id: string) => ({
      lean: async () => {
        const u = users.get(id);
        if (!u) return null;
        u.tokenVersion = (u.tokenVersion ?? 0) + 1;
        return u;
      },
    })),
  },
}));

import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { requireAuth } from '../middleware/auth';
import { globalErrorHandler } from './errors';
import { generateToken } from './jwt';
import { config } from '../config';
import { clearSessionCacheForTests, forgetSession } from './session';
import authRoutes from '../routes/auth';

const ID = '64b7f0c2a1b2c3d4e5f60718';

const app = express();
app.use(cookieParser());
app.use('/api/auth', authRoutes);
app.get('/private', requireAuth, (req, res) => res.json({ userId: req.userId }));
app.use(globalErrorHandler);

describe('token revocation (F-014)', () => {
  beforeEach(() => {
    users.clear();
    clearSessionCacheForTests();
  });

  it('accepts a live session', async () => {
    users.set(ID, { tokenVersion: 0 });
    const res = await request(app)
      .get('/private')
      .set('Cookie', `token=${generateToken(ID, 0)}`)
      .expect(200);
    expect(res.body.userId).toBe(ID);
  });

  it('rejects a validly signed token for a user that does not exist', async () => {
    await request(app)
      .get('/private')
      .set('Cookie', `token=${generateToken(ID, 0)}`)
      .expect(401);
  });

  it('rejects the old token after logout, at once', async () => {
    users.set(ID, { tokenVersion: 0 });
    const cookie = `token=${generateToken(ID, 0)}`;
    await request(app).get('/private').set('Cookie', cookie).expect(200); // now cached
    await request(app).post('/api/auth/logout').set('Cookie', cookie).expect(200);
    await request(app).get('/private').set('Cookie', cookie).expect(401);
    // A fresh login carries the new version.
    await request(app)
      .get('/private')
      .set('Cookie', `token=${generateToken(ID, 1)}`)
      .expect(200);
  });

  it('rejects the old token at once when another write changed the version', async () => {
    users.set(ID, { tokenVersion: 0 });
    const cookie = `token=${generateToken(ID, 0)}`;
    await request(app).get('/private').set('Cookie', cookie).expect(200); // now cached
    users.set(ID, { tokenVersion: 1 });
    forgetSession(ID);
    await request(app).get('/private').set('Cookie', cookie).expect(401);
  });

  it('keeps tokens issued before versioning valid (no forced sign-out on deploy)', async () => {
    users.set(ID, {}); // existing user document without the field
    const legacy = jwt.sign({ id: ID }, config.jwt.secret, { expiresIn: '1h' });
    await request(app).get('/private').set('Cookie', `token=${legacy}`).expect(200);
  });
});
