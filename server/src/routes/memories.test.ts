import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Route tests sign tokens for users that exist in no database.
vi.mock('../utils/session', () => ({
  isSessionValid: async () => true,
  revokeSessions: async () => {},
}));
vi.mock('../services/productEvents', () => ({ recordEvent: vi.fn() }));

const db = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('../models/Memory', () => ({
  MEMORY_FACT_MAX: 200,
  Memory: {
    find: vi.fn((filter: any) => ({
      sort: () => ({ lean: async () => db.rows.filter((r) => r.userId === filter.userId) }),
    })),
    findOne: vi.fn(async (filter: any) => {
      const row = db.rows.find((r) => r._id === filter._id && r.userId === filter.userId);
      if (!row) return null;
      return {
        ...row,
        save: vi.fn(async function (this: any) {
          Object.assign(row, { fact: this.fact });
        }),
        deleteOne: vi.fn(async () => {
          db.rows = db.rows.filter((r) => r !== row);
        }),
      };
    }),
    deleteMany: vi.fn(async (filter: any) => {
      const before = db.rows.length;
      db.rows = db.rows.filter((r) => r.userId !== filter.userId);
      return { deletedCount: before - db.rows.length };
    }),
  },
}));

import request from 'supertest';
import app from '../app';
import { generateToken } from '../utils/jwt';
import { recordEvent } from '../services/productEvents';

const ME = '64b7f0c2a1b2c3d4e5f60718';
const OTHER = '64b7f0c2a1b2c3d4e5f60719';
const mine = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const theirs = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const cookie = `token=${generateToken(ME)}`;
const now = new Date('2026-12-14T00:00:00Z');

beforeEach(() => {
  process.env.FEATURES = 'memory';
  db.rows = [
    { _id: mine, userId: ME, fact: 'has a cat named Biscuit', createdAt: now, updatedAt: now },
    { _id: theirs, userId: OTHER, fact: 'secret of someone else', createdAt: now, updatedAt: now },
  ];
  vi.mocked(recordEvent).mockClear();
});
afterEach(() => {
  delete process.env.FEATURES;
});

describe('/api/memories', () => {
  it('is invisible (404) while the memory flag is off', async () => {
    delete process.env.FEATURES;
    await request(app).get('/api/memories').set('Cookie', cookie).expect(404);
  });

  it('requires a session', async () => {
    await request(app).get('/api/memories').expect(401);
  });

  it("lists only the signed-in user's memories", async () => {
    const res = await request(app).get('/api/memories').set('Cookie', cookie).expect(200);
    expect(res.body.data.memories).toEqual([
      expect.objectContaining({ id: mine, fact: 'has a cat named Biscuit' }),
    ]);
  });

  it('edits a memory, trimming and bounding the text', async () => {
    await request(app)
      .patch(`/api/memories/${mine}`)
      .set('Cookie', cookie)
      .send({ fact: '  has two cats  ' })
      .expect(200);
    expect(db.rows.find((r) => r._id === mine).fact).toBe('has two cats');
    await request(app)
      .patch(`/api/memories/${mine}`)
      .set('Cookie', cookie)
      .send({ fact: 'x'.repeat(201) })
      .expect(400);
  });

  it("cannot touch another user's memory or a malformed id", async () => {
    await request(app).delete(`/api/memories/${theirs}`).set('Cookie', cookie).expect(404);
    await request(app).delete('/api/memories/not-an-id').set('Cookie', cookie).expect(404);
    expect(db.rows).toHaveLength(2);
  });

  it('deletes one memory and records a content-free event', async () => {
    await request(app).delete(`/api/memories/${mine}`).set('Cookie', cookie).expect(200);
    expect(db.rows.map((r) => r._id)).toEqual([theirs]);
    expect(recordEvent).toHaveBeenCalledWith(ME, 'memory_deleted');
  });

  it('"forget everything" wipes only this user', async () => {
    const res = await request(app).delete('/api/memories').set('Cookie', cookie).expect(200);
    expect(res.body.data.deleted).toBe(1);
    expect(db.rows.map((r) => r._id)).toEqual([theirs]);
    expect(recordEvent).toHaveBeenCalledWith(ME, 'memory_wiped', { count: 1 });
  });
});
