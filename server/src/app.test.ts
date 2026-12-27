import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from './app';
import { generateToken } from './utils/jwt';

// No database is connected in unit tests, which is exactly the outage case.
describe('app hardening (audit B7)', () => {
  it('keeps liveness green but reports the database as down', async () => {
    const res = await request(app).get('/api/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', db: 'down' });
  });

  it('fails readiness while MongoDB is unreachable (F-010)', async () => {
    const res = await request(app).get('/api/health/ready').expect(503);
    expect(res.body).toMatchObject({ status: 'degraded', db: 'down' });
  });

  it('answers malformed JSON with 400, not 500 (F-011)', async () => {
    const res = await request(app)
      .post('/api/auth/google')
      .set('Content-Type', 'application/json')
      .send('{"credential":')
      .expect(400);
    expect(res.body.code).toBe('BAD_JSON');
  });

  it('rate-limits signed-in users separately even behind one IP (F-005)', async () => {
    const userA = `token=${generateToken('aaaaaaaaaaaaaaaaaaaaaaaa')}`;
    const userB = `token=${generateToken('bbbbbbbbbbbbbbbbbbbbbbbb')}`;
    // Unknown /api routes still pass through the global limiter (then 404).
    for (let i = 0; i < 10; i += 1) {
      await request(app).get('/api/nope').set('Cookie', userA).expect(404);
    }
    await request(app).get('/api/nope').set('Cookie', userA).expect(429);
    await request(app).get('/api/nope').set('Cookie', userB).expect(404);
  });
});

describe('globalErrorHandler client-mistake mapping', () => {
  it('maps a Mongoose CastError (bad ObjectId) to 400', async () => {
    const express = (await import('express')).default;
    const mongoose = (await import('mongoose')).default;
    const { globalErrorHandler } = await import('./utils/errors');
    const mini = express();
    mini.get('/x/:id', (req, _res, next) => {
      next(new mongoose.Error.CastError('ObjectId', req.params.id, '_id'));
    });
    mini.use(globalErrorHandler);
    const res = await request(mini).get('/x/not-an-id').expect(400);
    expect(res.body.code).toBe('BAD_ID');
  });
});

describe('deploy drain (F-013)', () => {
  it('refuses new requests with 503 + Retry-After while draining', async () => {
    const { drain, resetDrainForTests } = await import('./utils/drain');
    await drain(0);
    try {
      const res = await request(app).get('/api/health').expect(503);
      expect(res.headers['retry-after']).toBe('2');
      expect(res.body.code).toBe('SERVER_RESTARTING');
    } finally {
      resetDrainForTests();
    }
  });
});
