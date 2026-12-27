import { Types } from 'mongoose';
import { ProductEvent, type ProductEventType } from '../models/ProductEvent';
import { featuresFor, FEATURE_FLAGS } from '../features/flags';

/** Numeric props only, bounded: names are short identifiers, values finite. */
export type EventProps = Record<string, number>;

const PROP_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

export function cleanProps(props: EventProps = {}): EventProps {
  const out: EventProps = {};
  for (const [k, v] of Object.entries(props).slice(0, 8)) {
    if (PROP_KEY.test(k) && typeof v === 'number' && Number.isFinite(v)) {
      out[k] = Math.max(-1e9, Math.min(1e9, v));
    }
  }
  return out;
}

/**
 * Record one product event. Fire-and-forget: analytics must never fail or
 * slow down the request that triggered it.
 */
export function recordEvent(userId: string, type: ProductEventType, props?: EventProps): void {
  if (!Types.ObjectId.isValid(userId)) return;
  const on = featuresFor(userId);
  const flags = FEATURE_FLAGS.filter((f) => on[f]);
  void ProductEvent.create({ userId, type, flags, props: cleanProps(props) }).catch(() => {
    /* analytics is best-effort */
  });
}
