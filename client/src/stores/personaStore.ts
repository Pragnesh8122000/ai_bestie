import { create } from 'zustand';
import { personaApi, Persona, Archetype, UpdatePersonaInput } from '../api/persona';

interface PersonaState {
  personas: Persona[];
  activePersonaId: string | null;
  archetypes: Archetype[];
  isLoading: boolean;
  error: string | null;

  fetchArchetypes: () => Promise<void>;
  fetchPersonas: () => Promise<void>;
  updatePersona: (id: string, data: UpdatePersonaInput) => Promise<Persona>;
  deletePersona: (id: string) => Promise<void>;
  setActivePersona: (id: string) => void;
  upsertPersona: (persona: Persona) => void;
  clearError: () => void;
}

// Bumped on sign-in and sign-out, so a late list can't restore another account's personas.
let personaSessionId = 0;

export const usePersonaStore = create<PersonaState>((set) => ({
  personas: [],
  activePersonaId: null,
  archetypes: [],
  isLoading: false,
  error: null,

  fetchArchetypes: async () => {
    try {
      const response = await personaApi.getArchetypes();
      set({ archetypes: response.data.data.archetypes });
    } catch (error: any) {
      set({ error: error.response?.data?.message || 'Failed to fetch archetypes' });
    }
  },

  fetchPersonas: async () => {
    const session = personaSessionId;
    try {
      set({ isLoading: true, error: null });
      const response = await personaApi.list();
      if (session !== personaSessionId) return;
      const personas = response.data.data.personas;
      set((state) => ({
        personas,
        isLoading: false,
        activePersonaId: state.activePersonaId || personas[0]?.id || null,
      }));
    } catch (error: any) {
      if (session !== personaSessionId) return;
      set({ error: error.response?.data?.message || 'Failed to fetch personas', isLoading: false });
    }
  },

  updatePersona: async (id: string, data: UpdatePersonaInput) => {
    try {
      set({ error: null });
      const response = await personaApi.update(id, data);
      const updated = response.data.data.persona;
      set((state) => ({
        personas: state.personas.map((p) => (p.id === id ? updated : p)),
      }));
      return updated;
    } catch (error: any) {
      set({ error: error.response?.data?.message || 'Failed to update persona' });
      throw error;
    }
  },

  deletePersona: async (id: string) => {
    try {
      await personaApi.delete(id);
      set((state) => ({
        personas: state.personas.filter((p) => p.id !== id),
        activePersonaId:
          state.activePersonaId === id
            ? state.personas.find((p) => p.id !== id)?.id || null
            : state.activePersonaId,
      }));
    } catch (error: any) {
      set({ error: error.response?.data?.message || 'Failed to delete persona' });
      throw error;
    }
  },

  setActivePersona: (id: string) => {
    set({ activePersonaId: id });
  },

  upsertPersona: (persona) => {
    set((state) => {
      const exists = state.personas.some((p) => p.id === persona.id);
      const personas = exists
        ? state.personas.map((p) => (p.id === persona.id ? persona : p))
        : [...state.personas, persona];
      return { personas, activePersonaId: state.activePersonaId || persona.id };
    });
  },

  clearError: () => set({ error: null }),
}));

export function resetPersonaSession(): void {
  ++personaSessionId;
  usePersonaStore.setState({ personas: [], activePersonaId: null, isLoading: false, error: null });
}
