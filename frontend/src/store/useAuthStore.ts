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

export const useAuthStore = create<AuthState>((set) => ({
  user: JSON.parse(localStorage.getItem('user') || 'null'),
  token: localStorage.getItem('token'),
  workerUser: JSON.parse(localStorage.getItem('worker_user') || 'null'),
  workerToken: localStorage.getItem('worker_token'),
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
