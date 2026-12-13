import apiClient from './client';

export interface Memory {
  id: string;
  fact: string;
  createdAt: string;
  updatedAt: string;
}

export const MEMORY_FACT_MAX = 200;

export const memoryApi = {
  list: () => apiClient.get<{ success: boolean; data: { memories: Memory[] } }>('/memories'),
  update: (id: string, fact: string) =>
    apiClient.patch<{ success: boolean; data: { memory: Memory } }>(`/memories/${id}`, { fact }),
  remove: (id: string) => apiClient.delete<{ success: boolean }>(`/memories/${id}`),
  wipe: () => apiClient.delete<{ success: boolean; data: { deleted: number } }>('/memories'),
};
