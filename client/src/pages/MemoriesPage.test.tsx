// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

vi.mock('../api/memory', () => ({
  MEMORY_FACT_MAX: 200,
  memoryApi: { list: vi.fn(), update: vi.fn(), remove: vi.fn(), wipe: vi.fn() },
}));

import { memoryApi } from '../api/memory';
import MemoriesPage from './MemoriesPage';

const at = '2026-12-14T00:00:00Z';
const ok = <T,>(data: T) => Promise.resolve({ data: { success: true, data } } as never);
const two = [
  { id: 'a', fact: 'has a cat named Biscuit', createdAt: at, updatedAt: at },
  { id: 'b', fact: 'likes green tea', createdAt: at, updatedAt: at },
];

const renderPage = () =>
  render(
    <MemoryRouter>
      <MemoriesPage />
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.mocked(memoryApi.list).mockImplementation(() => ok({ memories: two }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MemoriesPage', () => {
  it('lists what is remembered', async () => {
    renderPage();
    const list = await screen.findByRole('list', { name: 'Memories' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('has a cat named Biscuit')).toBeInTheDocument();
  });

  it('explains the empty state instead of looking broken', async () => {
    vi.mocked(memoryApi.list).mockImplementation(() => ok({ memories: [] }));
    renderPage();
    expect(await screen.findByText('Nothing remembered yet')).toBeInTheDocument();
  });

  it('edits a memory in place', async () => {
    vi.mocked(memoryApi.update).mockImplementation(() =>
      ok({ memory: { ...two[0], fact: 'has two cats' } }),
    );
    renderPage();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Edit: has a cat named Biscuit' }),
    );
    const input = screen.getByLabelText('Edit memory');
    await userEvent.clear(input);
    await userEvent.type(input, 'has two cats{Enter}');
    expect(memoryApi.update).toHaveBeenCalledWith('a', 'has two cats');
    expect(await screen.findByText('has two cats')).toBeInTheDocument();
  });

  it('deletes one memory', async () => {
    vi.mocked(memoryApi.remove).mockImplementation(() => ok({}));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete: likes green tea' }));
    await waitFor(() => expect(screen.queryByText('likes green tea')).not.toBeInTheDocument());
    expect(memoryApi.remove).toHaveBeenCalledWith('b');
  });

  it('asks before forgetting everything', async () => {
    vi.mocked(memoryApi.wipe).mockImplementation(() => ok({ deleted: 2 }));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Forget everything' }));
    expect(memoryApi.wipe).not.toHaveBeenCalled();
    expect(screen.getByText(/Forget all 2 memories/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Yes, forget everything' }));
    expect(await screen.findByText('Nothing remembered yet')).toBeInTheDocument();
  });

  it('shows an error when a delete fails and keeps the memory', async () => {
    vi.mocked(memoryApi.remove).mockImplementation(() => Promise.reject(new Error('net')));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete: likes green tea' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete');
    expect(screen.getByText('likes green tea')).toBeInTheDocument();
  });
});
