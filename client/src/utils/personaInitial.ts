/** First letter or digit of a persona's name, uppercased; '?' when there is none. */
export function personaInitial(name: string | undefined): string {
  const letter = name?.trim().match(/\p{L}|\p{N}/u)?.[0];
  return letter ? letter.toLocaleUpperCase() : '?';
}
