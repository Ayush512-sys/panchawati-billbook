import axios from 'axios';
import { useAuthStore } from './store/useAuthStore';

// Use relative URL so Vite proxy handles it in dev, use absolute in production
export const API_URL = import.meta.env.PROD ? 'https://backend-nine-phi-tms0hdue3l.vercel.app/api' : '/api';

export const api = axios.create({
  baseURL: API_URL,
});

// Add a request interceptor to automatically attach the appropriate token
api.interceptors.request.use((config) => {
  const state = useAuthStore.getState();
  const isWorkerRoute = typeof window !== 'undefined' && window.location.pathname.startsWith('/worker');
  const token = isWorkerRoute ? (state.workerToken || state.token) : state.token;
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Add a response interceptor to handle 401 Unauthorized errors on protected routes
api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401) {
      if (!error.config?.url?.includes('/auth/login')) {
        const isWorkerRoute = typeof window !== 'undefined' && window.location.pathname.startsWith('/worker');
        if (isWorkerRoute) {
          useAuthStore.getState().logoutWorker();
          if (window.location.pathname !== '/worker/login') {
            window.location.href = '/worker/login';
          }
        } else {
          useAuthStore.getState().logout();
          if (window.location.pathname !== '/login') {
            window.location.href = '/login';
          }
        }
      }
    }
    return Promise.reject(error);
  }
);

export default api;
