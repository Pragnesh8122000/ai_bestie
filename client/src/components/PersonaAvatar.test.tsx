// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@testing-library/jest-dom/vitest';
import PersonaAvatar from './PersonaAvatar';
import { personaInitial } from '../utils/personaInitial';

describe('PersonaAvatar', () => {
  it("shows the persona's own initial, not the avatar file's", () => {
    render(<PersonaAvatar name="Atlas" avatarId="mentor-male-01" />);
    expect(screen.getByTestId('persona-avatar')).toHaveTextContent('A');
  });

  it('handles lowercase, leading symbols, non-Latin names and blanks', () => {
    expect(personaInitial('sam')).toBe('S');
    expect(personaInitial('  ✨Riya')).toBe('R');
    expect(personaInitial('आरव')).toBe('आ');
    expect(personaInitial('')).toBe('?');
  });
});
