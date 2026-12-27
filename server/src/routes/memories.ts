import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { AppError, catchAsync } from '../utils/errors';
import { isFeatureEnabled } from '../features/flags';
import { Memory, MEMORY_FACT_MAX } from '../models/Memory';
import { recordEvent } from '../services/productEvents';

/**
 * The user's own view of what the companion remembers (feature A1). Every
 * route is scoped to the signed-in user and answers 404 while the `memory`
 * flag is off for them, so the feature is invisible outside its cohort.
 */
const router = Router();
router.use(requireAuth);
router.use((req, _res, next) => {
  if (!isFeatureEnabled('memory', req.userId!)) return next(new AppError('Not found', 404));
  next();
});

const serialize = (m: { _id: unknown; fact: string; createdAt: Date; updatedAt: Date }) => ({
  id: String(m._id),
  fact: m.fact,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
});

const editSchema = z.object({ fact: z.string().trim().min(1).max(MEMORY_FACT_MAX) });

const findOwn = async (userId: string, id: string) => {
  if (!mongoose.isValidObjectId(id)) throw new AppError('Memory not found', 404);
  const memory = await Memory.findOne({ _id: id, userId });
  if (!memory) throw new AppError('Memory not found', 404);
  return memory;
};

router.get(
  '/',
  catchAsync(async (req, res) => {
    const memories = await Memory.find({ userId: req.userId }).sort({ updatedAt: -1 }).lean();
    res.json({ success: true, data: { memories: memories.map(serialize) } });
  }),
);

router.patch(
  '/:id',
  catchAsync(async (req, res) => {
    const { fact } = editSchema.parse(req.body);
    const memory = await findOwn(req.userId!, String(req.params.id));
    memory.fact = fact;
    memory.sourceConversationId = null;
    await memory.save();
    res.json({ success: true, data: { memory: serialize(memory) } });
  }),
);

router.delete(
  '/:id',
  catchAsync(async (req, res) => {
    const memory = await findOwn(req.userId!, String(req.params.id));
    await memory.deleteOne();
    recordEvent(req.userId!, 'memory_deleted');
    res.json({ success: true });
  }),
);

// "Forget everything": wipes every memory for this user.
router.delete(
  '/',
  catchAsync(async (req, res) => {
    const { deletedCount } = await Memory.deleteMany({ userId: req.userId });
    recordEvent(req.userId!, 'memory_wiped', { count: deletedCount });
    res.json({ success: true, data: { deleted: deletedCount } });
  }),
);

export default router;
