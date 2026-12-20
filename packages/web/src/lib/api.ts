import type { PageSnapshot, Role } from '@blocks/shared';

const TOKEN_KEY = 'blocks.token';
const USER_KEY = 'blocks.user';

export interface User {
  id: string;
  email: string;
  name: string;
}

export interface PageInfo {
  id: string;
  parentId: string | null;
  workspaceId: string;
  title: string;
  icon: string | null;
  role: Role;
  updatedAt: string;
}

export interface SearchHit {
  pageId: string;
  title: string;
  icon: string | null;
  content: string;
  blockIds: string[];
}

export interface Citation {
  n: number;
  pageId: string;
  title: string;
  blockId: string | null;
  snippet: string;
}

export interface Answer {
  answer: string;
  citations: Citation[];
  mode: 'llm' | 'extractive';
}

export const session = {
  get token(): string | null {
    return localStorage.getItem(TOKEN_KEY);
  },
  get user(): User | null {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as User) : null;
  },
  save(token: string, user: User): void {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user));
  },
  clear(): void {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  },
};

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(session.token ? { Authorization: `Bearer ${session.token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && session.token) {
    session.clear();
    window.location.reload();
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  register: (email: string, name: string, password: string) =>
    call<{ token: string; user: User }>('POST', '/api/auth/register', { email, name, password }),
  login: (email: string, password: string) => call<{ token: string; user: User }>('POST', '/api/auth/login', { email, password }),
  pages: () => call<{ pages: PageInfo[] }>('GET', '/api/pages'),
  page: (id: string) => call<{ snapshot: PageSnapshot; role: Role }>('GET', `/api/pages/${id}`),
  createPage: (input: { parentId?: string | null; title?: string; icon?: string }) => call<{ id: string }>('POST', '/api/pages', input),
  deletePage: (id: string) => call<void>('DELETE', `/api/pages/${id}`),
  sharing: (id: string) => call<{ people: { id: string; name: string; email: string; role: Role }[] }>('GET', `/api/pages/${id}/share`),
  share: (id: string, email: string, role: Role | null) => call<{ ok: true }>('POST', `/api/pages/${id}/share`, { email, role }),
  search: (q: string) => call<{ results: SearchHit[] }>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  ask: (question: string) => call<Answer>('POST', '/api/ai/ask', { question }),
};
