import mongoose, { Schema, type Document, type Types } from 'mongoose';

/**
 * A durable fact the companion remembers about a user (feature A1, flag
 * `memory`). Shared by all of the user's personas. Facts are short, written
 * in the third person ("has a cat named Biscuit"), and fully user-controlled:
 * they can be listed, edited and deleted from the Memories page. Never log
 * `fact`: it is personal content.
 */
export const MEMORY_FACT_MAX = 200;
export const MEMORIES_PER_USER_MAX = 60;

export interface IMemory extends Document {
  userId: Types.ObjectId;
  fact: string;
  /** Conversation it was learned from (null once edited by hand). */
  sourceConversationId: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const memorySchema = new Schema<IMemory>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    fact: { type: String, required: true, trim: true, maxlength: MEMORY_FACT_MAX },
    sourceConversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', default: null },
  },
  { timestamps: true },
);

memorySchema.index({ userId: 1, updatedAt: -1 });

export const Memory = mongoose.model<IMemory>('Memory', memorySchema);
