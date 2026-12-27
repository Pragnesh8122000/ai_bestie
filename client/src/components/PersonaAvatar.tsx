import { personaInitial } from '../utils/personaInitial';

/**
 * A persona's avatar: the gradient of its avatar id with the initial of the
 * persona's own name. The static /avatars/*.svg files bake in a fixed letter
 * (so "Atlas" on mentor-male-01 showed "M"); this never disagrees with the name.
 */
const GRADIENTS: Record<string, [string, string]> = {
  'friend-female-01': ['#10b981', '#6ee7b7'],
  'friend-female-02': ['#047857', '#34d399'],
  'friend-male-01': ['#059669', '#34d399'],
  'friend-male-02': ['#0d9488', '#2dd4bf'],
  'mentor-female-01': ['#7c3aed', '#a78bfa'],
  'mentor-female-02': ['#6d28d9', '#8b5cf6'],
  'mentor-male-01': ['#6574d0', '#a78bfa'],
  'mentor-male-02': ['#4338ca', '#7c3aed'],
};
const FALLBACK: [string, string] = ['#6574d0', '#a78bfa'];

interface Props {
  name: string;
  avatarId?: string;
  className?: string;
}

export default function PersonaAvatar({ name, avatarId, className = '' }: Props) {
  const [from, to] = (avatarId && GRADIENTS[avatarId]) || FALLBACK;
  return (
    <span
      aria-hidden="true"
      data-testid="persona-avatar"
      className={`flex items-center justify-center font-sans font-semibold text-white ${className}`}
      style={{ backgroundImage: `linear-gradient(135deg, ${from}, ${to})` }}
    >
      {personaInitial(name)}
    </span>
  );
}
