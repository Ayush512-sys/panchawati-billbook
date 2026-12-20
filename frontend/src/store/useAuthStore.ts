import { create } from 'zustand';

interface User {
  id: number;
  name: string;
  email: string;
  role: string;
  location_id?: number | null;
  location_name?: string | null;
}

interface AuthState {
  user: User | null;
  token: string | null;
  workerUser: User | null;
  workerToken: string | null;
  login: (user: User, token: string) => void;
  logout: () => void;
  loginWorker: (user: User, token: string) => void;
  logoutWorker: () => void;
}

// Auto-sanitize legacy sessions: ensure a non-Admin (Worker) stored in `user`
// never hijacks the main Owner app (`/`, `/inventory`, `/login`).
function loadInitialSessions() {
  let ownerUser: User | null = null;
  let ownerToken: string | null = localStorage.getItem('token');
  let workerUser: User | null = null;
  let workerToken: string | null = localStorage.getItem('worker_token');

  try {
    ownerUser = JSON.parse(localStorage.getItem('user') || 'null');
  } catch {
    ownerUser = null;
  }
  try {
    workerUser = JSON.parse(localStorage.getItem('worker_user') || 'null');
  } catch {
    workerUser = null;
  }

  if (ownerUser && ownerUser.role !== 'Admin') {
    if (!workerUser) {
      workerUser = ownerUser;
      workerToken = ownerToken;
      localStorage.setItem('worker_user', JSON.stringify(workerUser));
      if (workerToken) localStorage.setItem('worker_token', workerToken);
    }
    ownerUser = null;
    ownerToken = null;
    localStorage.removeItem('user');
    localStorage.removeItem('token');
  }

  return { ownerUser, ownerToken, workerUser, workerToken };
}

const initial = loadInitialSessions();

export const useAuthStore = create<AuthState>((set) => ({
  user: initial.ownerUser,
  token: initial.ownerToken,
  workerUser: initial.workerUser,
  workerToken: initial.workerToken,
  login: (user, token) => {
    localStorage.setItem('user', JSON.stringify(user));
    localStorage.setItem('token', token);
    set({ user, token });
  },
  logout: () => {
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    set({ user: null, token: null });
  },
  loginWorker: (workerUser, workerToken) => {
    localStorage.setItem('worker_user', JSON.stringify(workerUser));
    localStorage.setItem('worker_token', workerToken);
    set({ workerUser, workerToken });
  },
  logoutWorker: () => {
    localStorage.removeItem('worker_user');
    localStorage.removeItem('worker_token');
    set({ workerUser: null, workerToken: null });
  },
}));
