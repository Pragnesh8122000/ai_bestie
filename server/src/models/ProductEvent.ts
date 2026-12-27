import mongoose, { Schema, type Document, type Types } from 'mongoose';

/**
 * Content-free product analytics: which user did what kind of thing, when,
 * with which feature flags on. Never message text, transcripts, memories or
 * any free-form string: `props` holds bounded numbers only. Powers the
 * keep/kill rules in audit/PHASE2.md (`npm run product-report -w server`).
 */
export const PRODUCT_EVENT_TYPES = [
  // Sent by the client.
  'session_start',
  'call_start',
  'call_end',
  'recap_opened',
  // Recorded by the server as features run.
  'memory_recalled',
  'memory_deleted',
  'memory_wiped',
  'checkin_shown',
  'checkin_replied',
  'persona_created',
] as const;

export type ProductEventType = (typeof PRODUCT_EVENT_TYPES)[number];

export interface IProductEvent extends Document {
  userId: Types.ObjectId;
  type: ProductEventType;
  at: Date;
  /** Feature flags that were on for this user when the event happened. */
  flags: string[];
  props: Map<string, number>;
}

// Kept long enough for D30 cohorts, then dropped by Mongo itself.
const RETENTION_SECONDS = 180 * 24 * 3600;

const productEventSchema = new Schema<IProductEvent>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: PRODUCT_EVENT_TYPES, required: true },
    at: { type: Date, default: Date.now },
    flags: { type: [String], default: [] },
    props: { type: Map, of: Number, default: {} },
  },
  { versionKey: false },
);

productEventSchema.index({ at: 1 }, { expireAfterSeconds: RETENTION_SECONDS });
productEventSchema.index({ type: 1, at: 1 });
productEventSchema.index({ userId: 1, at: 1 });

export const ProductEvent = mongoose.model<IProductEvent>('ProductEvent', productEventSchema);
