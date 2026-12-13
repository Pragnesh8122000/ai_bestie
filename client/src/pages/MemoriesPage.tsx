import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { memoryApi, MEMORY_FACT_MAX, type Memory } from '../api/memory';

/**
 * What the companion remembers about the user (feature A1, flag `memory`).
 * Everything here is the user's to change: edit a fact, delete it, or wipe
 * them all. New facts are picked up a couple of minutes after a chat goes
 * quiet, so the page says so instead of looking broken when it is empty.
 */
export default function MemoriesPage() {
  const navigate = useNavigate();
  const [memories, setMemories] = useState<Memory[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    memoryApi
      .list()
      .then((res) => setMemories(res.data.data.memories))
      .catch(() => {
        setMemories([]);
        setError('Could not load memories. Check your connection and try again.');
      });
  }, []);

  useEffect(() => {
    if (editingId) inputRef.current?.focus();
  }, [editingId]);

  const startEdit = (m: Memory) => {
    setEditingId(m.id);
    setDraft(m.fact);
    setError(null);
  };

  const saveEdit = async () => {
    const id = editingId;
    const fact = draft.trim();
    if (!id || !fact) return;
    setBusyId(id);
    try {
      const res = await memoryApi.update(id, fact);
      const saved = res.data.data.memory;
      setMemories((list) => (list ?? []).map((m) => (m.id === id ? saved : m)));
      setEditingId(null);
    } catch {
      setError('Could not save that change. Try again.');
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    setBusyId(id);
    try {
      await memoryApi.remove(id);
      setMemories((list) => (list ?? []).filter((m) => m.id !== id));
    } catch {
      setError('Could not delete that memory. Try again.');
    } finally {
      setBusyId(null);
    }
  };

  const wipe = async () => {
    setBusyId('all');
    try {
      await memoryApi.wipe();
      setMemories([]);
      setConfirmWipe(false);
    } catch {
      setError('Could not clear memories. Try again.');
    } finally {
      setBusyId(null);
    }
  };

  const pill =
    'min-h-11 rounded-full border px-4 font-mono text-[11px] uppercase tracking-[0.14em] transition-colors disabled:opacity-50';

  return (
    <main className="min-h-screen bg-ink px-5 py-8 sm:px-8 sm:py-12">
      <div className="mx-auto w-full max-w-2xl">
        <button
          type="button"
          onClick={() => navigate('/', { replace: true })}
          className="mb-10 min-h-11 rounded-full border border-line px-5 font-mono text-[11px] uppercase tracking-[0.16em] text-linen-dim transition-colors hover:border-ember hover:text-ember"
        >
          Back to chat
        </button>

        <header className="mb-8">
          <p className="mb-3 font-mono text-[11px] uppercase tracking-[0.2em] text-ember">
            Memories
          </p>
          <h1 className="font-display text-4xl tracking-tight text-linen sm:text-5xl">
            What your besties remember
          </h1>
          <p className="mt-3 max-w-xl font-sans text-sm leading-6 text-linen-dim sm:text-base">
            Things you’ve shared that your besties keep in mind between chats. New ones appear a
            couple of minutes after a conversation goes quiet. Health, money and other private
            details are only kept if you ask. Edit or delete anything.
          </p>
        </header>

        {error && (
          <p
            role="alert"
            className="mb-5 rounded-2xl border border-ember/40 bg-ember/10 px-5 py-4 text-sm text-ember-soft"
          >
            {error}
          </p>
        )}

        {memories === null ? (
          <div className="space-y-3" aria-label="Loading memories">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-16 animate-pulse rounded-2xl bg-clay/25" />
            ))}
          </div>
        ) : memories.length === 0 ? (
          <section className="rounded-[28px] border border-line/70 bg-clay/20 p-8 text-center">
            <h2 className="font-display text-2xl text-linen">Nothing remembered yet</h2>
            <p className="mt-2 text-sm leading-6 text-linen-dim">
              Chat for a bit. Names, plans and the things you care about will show up here.
            </p>
          </section>
        ) : (
          <>
            <ul className="space-y-3" aria-label="Memories">
              {memories.map((m) => (
                <li
                  key={m.id}
                  className="flex flex-wrap items-center gap-3 rounded-2xl border border-line/60 bg-clay/15 px-4 py-3"
                >
                  {editingId === m.id ? (
                    <form
                      className="flex w-full flex-wrap items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveEdit();
                      }}
                    >
                      <label htmlFor={`memory-${m.id}`} className="sr-only">
                        Edit memory
                      </label>
                      <input
                        id={`memory-${m.id}`}
                        ref={inputRef}
                        value={draft}
                        maxLength={MEMORY_FACT_MAX}
                        onChange={(e) => setDraft(e.target.value)}
                        onKeyDown={(e) => e.key === 'Escape' && setEditingId(null)}
                        className="min-h-11 min-w-0 flex-1 rounded-xl border border-line bg-ink px-3 font-sans text-sm text-linen outline-none focus:border-ember"
                      />
                      <button
                        type="submit"
                        disabled={!draft.trim() || busyId === m.id}
                        className={`${pill} border-ember text-ember hover:bg-ember/10`}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className={`${pill} border-line text-linen-dim hover:text-linen`}
                      >
                        Cancel
                      </button>
                    </form>
                  ) : (
                    <>
                      <p className="min-w-0 flex-1 basis-full font-sans sm:basis-0 text-sm leading-6 text-linen [overflow-wrap:anywhere]">
                        {m.fact}
                      </p>
                      <div className="ml-auto flex gap-2">
                        <button
                          type="button"
                          onClick={() => startEdit(m)}
                          aria-label={`Edit: ${m.fact}`}
                          className={`${pill} border-line text-linen-dim hover:border-ember hover:text-ember`}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => void remove(m.id)}
                          disabled={busyId === m.id}
                          aria-label={`Delete: ${m.fact}`}
                          className={`${pill} border-line text-linen-dim hover:border-ember hover:text-ember`}
                        >
                          Delete
                        </button>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>

            <div className="mt-10 border-t border-line/60 pt-6">
              {confirmWipe ? (
                <div
                  className="flex flex-wrap items-center gap-3"
                  role="group"
                  aria-label="Confirm forget everything"
                >
                  <p className="font-sans text-sm text-linen">
                    Forget all {memories.length} memories? This can’t be undone.
                  </p>
                  <button
                    type="button"
                    onClick={() => void wipe()}
                    disabled={busyId === 'all'}
                    className={`${pill} border-ember bg-ember/15 text-ember`}
                  >
                    Yes, forget everything
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmWipe(false)}
                    className={`${pill} border-line text-linen-dim`}
                  >
                    Keep them
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmWipe(true)}
                  className={`${pill} border-line text-linen-dim hover:border-ember hover:text-ember`}
                >
                  Forget everything
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </main>
  );
}
