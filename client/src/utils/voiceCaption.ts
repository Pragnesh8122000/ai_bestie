/** Text under the voice orb, one per orb state. */
const STATE_LABEL = {
  idle: 'Ready',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
} as const;

export type OrbState = keyof typeof STATE_LABEL;

/** What the caption under the orb says: muted wins unless the persona is mid-reply. */
export function voiceCaption(state: OrbState, muted: boolean): string {
  return muted && state !== 'speaking' && state !== 'thinking' ? 'Muted' : STATE_LABEL[state];
}
