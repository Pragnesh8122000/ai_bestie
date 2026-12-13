import type { Page } from '@playwright/test';

const now = new Date('2026-12-13T10:00:00Z').toISOString();

const persona = {
  id: 'p1',
  name: 'Atlas',
  archetype: 'mentor' as const,
  avatarId: 'mentor-male-01',
  traits: { directness: 5, warmth: 5, proactivity: 5, depth: 5, accountability: 5 },
};

const messages = [
  { role: 'assistant', content: 'Hey! How was your day?', timestamp: now },
  {
    role: 'user',
    content:
      'Long day. Here is an unbroken string that must wrap: https://example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    timestamp: now,
  },
  { role: 'assistant', content: 'Want to talk it through?', timestamp: now },
];

const conversation = {
  id: 'c1',
  title: 'A very long conversation title that should never push the layout wider than the phone',
  personaId: 'p1',
  avatarId: 'mentor-male-01',
  lastMessageAt: now,
  createdAt: now,
  messageCount: messages.length,
  lastMessagePreview: 'Want to talk it through?',
};

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

/** Mock every /api call a signed-in chat page makes. */
export async function mockSignedIn(
  page: Page,
  opts: { features?: Record<string, boolean> } = {},
): Promise<void> {
  // Only real API paths: Vite serves app modules from /src/api/*.ts too.
  await page.route(
    (url) => url.pathname.startsWith('/api/'),
    (route) => {
      const url = new URL(route.request().url());
      const p = url.pathname.replace(/^\/api/, '');
      if (p === '/auth/me') {
        return route.fulfill(
          json({
            success: true,
            data: {
              user: {
                id: 'u1',
                email: 'kabir@example.com',
                name: 'Kabir',
                authProviders: ['password'],
                activePersonaId: 'p1',
                features: opts.features ?? {},
              },
            },
          }),
        );
      }
      if (p === '/conversations/default' || p === '/conversations/c1') {
        return route.fulfill(
          json({ success: true, data: { conversation: { ...conversation, messages }, persona } }),
        );
      }
      if (p === '/conversations') {
        return route.fulfill(
          json({ success: true, data: { conversations: [conversation], hasMore: false } }),
        );
      }
      if (p === '/memories')
        return route.fulfill(
          json({
            success: true,
            data: {
              memories: [
                {
                  id: 'm1',
                  fact: 'has a cat named Biscuit',
                  createdAt: '2026-12-14',
                  updatedAt: '2026-12-14',
                },
                {
                  id: 'm2',
                  fact: 'best friend Arjun is getting married on Jan 10 2027 and the user is best man, speech still unwritten',
                  createdAt: '2026-12-14',
                  updatedAt: '2026-12-14',
                },
                {
                  id: 'm3',
                  fact: 'x'.repeat(120),
                  createdAt: '2026-12-14',
                  updatedAt: '2026-12-14',
                },
              ],
            },
          }),
        );
      if (p === '/personas')
        return route.fulfill(json({ success: true, data: { personas: [persona] } }));
      if (p === '/avatars') return route.fulfill(json({ success: true, data: { avatars: [] } }));
      if (p.startsWith('/metrics')) return route.fulfill({ status: 204, body: '' });
      if (p.endsWith('/greeting/stream')) return route.fulfill(json({ success: false }, 409));
      return route.fulfill(json({ success: false, message: `unmocked ${p}` }, 404));
    },
  );
}
