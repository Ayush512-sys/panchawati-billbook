import { io } from 'socket.io-client';

const rawSocket = io(import.meta.env.PROD ? 'https://backend-nine-phi-tms0hdue3l.vercel.app' : '/', {
  autoConnect: false,
  path: '/socket.io',
});

// Vercel serverless backend does not keep persistent Socket.IO WebSockets open;
// only connect in local development to prevent continuous failed polling requests in production.
export const socket = {
  connect: () => {
    if (import.meta.env.DEV) {
      rawSocket.connect();
    }
  },
  disconnect: () => {
    if (import.meta.env.DEV) {
      rawSocket.disconnect();
    }
  },
  on: (event: string, cb: (...args: any[]) => void) => {
    if (import.meta.env.DEV) {
      rawSocket.on(event, cb);
    }
  },
  off: (event: string, cb?: (...args: any[]) => void) => {
    if (import.meta.env.DEV) {
      rawSocket.off(event, cb);
    }
  }
};
