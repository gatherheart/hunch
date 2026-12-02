export interface SearchMessage { type: 'search'; sessionId: string; query: string; urls: string[]; titles?: string[]; at: number }
