import { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useAuthStore } from '../store/useAuthStore';
import { api } from '../api';
import { Loader2, AlertCircle, ScanLine, Store } from 'lucide-react';

export default function WorkerLogin() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const loginWorker = useAuthStore((state) => state.loginWorker);
  const navigate = useNavigate();

  const handleFillWorker = (workerEmail: string) => {
    setEmail(workerEmail);
    setPassword('worker123');
    setError('');
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);
    try {
      const { data } = await api.post('/auth/login', { email: email.trim(), password });
      loginWorker(data.user, data.token);
      navigate('/worker');
    } catch (err: any) {
      if (err.response?.data?.message) {
        setError(err.response.data.message);
      } else {
        setError(err.message || 'Network error: Unable to reach server');
      }
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen w-screen items-center justify-center bg-gradient-to-br from-emerald-50 via-white to-teal-50 dark:from-zinc-950 dark:via-zinc-900 dark:to-zinc-950 px-4 py-8">
      <div className="z-10 w-full max-w-md overflow-hidden rounded-3xl border border-emerald-100 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-col items-center justify-center space-y-2 border-b border-emerald-100 bg-gradient-to-r from-emerald-600 to-teal-600 px-6 py-7 text-center text-white">
          <div className="w-14 h-14 rounded-2xl bg-white/20 backdrop-blur-sm flex items-center justify-center shadow-inner mb-1">
            <ScanLine className="w-8 h-8 text-white" />
          </div>
          <h3 className="text-xl font-extrabold tracking-tight">Panchawati Worker App</h3>
          <p className="text-xs text-emerald-100">Scan Items • Add / Reduce Stock • Quick Sale</p>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col space-y-4 px-6 py-6">
          {error && (
            <div className="flex items-start p-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl text-xs text-red-600 dark:text-red-400">
              <AlertCircle className="w-4 h-4 mr-2 flex-shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-zinc-400 mb-1">
              Worker Username / ID
            </label>
            <input
              type="text"
              required
              autoFocus
              autoComplete="username"
              placeholder="e.g. worker1 or worker2"
              className="block w-full rounded-xl border border-gray-300 px-3.5 py-3 text-sm placeholder-gray-400 shadow-sm focus:border-emerald-600 focus:outline-none focus:ring-1 focus:ring-emerald-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (error) setError('');
              }}
            />
          </div>

          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-zinc-400 mb-1">
              Password
            </label>
            <input
              type="password"
              required
              autoComplete="current-password"
              placeholder="Enter worker password"
              className="block w-full rounded-xl border border-gray-300 px-3.5 py-3 text-sm placeholder-gray-400 shadow-sm focus:border-emerald-600 focus:outline-none focus:ring-1 focus:ring-emerald-600 dark:border-zinc-700 dark:bg-zinc-800 dark:text-white"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError('');
              }}
            />
          </div>

          <button 
            type="submit"
            disabled={isLoading}
            className="flex h-12 w-full items-center justify-center rounded-xl bg-emerald-600 px-4 text-sm font-bold text-white shadow-lg shadow-emerald-600/20 hover:bg-emerald-700 focus:outline-none active:scale-[0.98] transition-all disabled:opacity-50"
          >
            {isLoading ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                Opening Worker Terminal...
              </>
            ) : (
              'Enter Worker App'
            )}
          </button>

          {/* 1-Tap Branch Worker Presets */}
          <div className="pt-3 border-t border-gray-100 dark:border-zinc-800 space-y-2">
            <p className="text-[11px] font-bold text-center text-gray-400 uppercase tracking-wider">
              Quick Fill Shop Worker Logins
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleFillWorker('worker1')}
                className="py-2 px-2.5 rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-400 text-xs font-bold flex items-center justify-center hover:bg-emerald-100 transition-colors"
              >
                <Store className="w-3.5 h-3.5 mr-1" /> Shop 1 (worker1)
              </button>
              <button
                type="button"
                onClick={() => handleFillWorker('worker2')}
                className="py-2 px-2.5 rounded-xl border border-indigo-200 dark:border-indigo-800/60 bg-indigo-50/70 dark:bg-indigo-950/20 text-indigo-700 dark:text-indigo-400 text-xs font-bold flex items-center justify-center hover:bg-indigo-100 transition-colors"
              >
                <Store className="w-3.5 h-3.5 mr-1" /> Shop 2 (worker2)
              </button>
            </div>

            <div className="text-center pt-1">
              <Link to="/login" className="text-xs text-gray-500 hover:text-gray-800 dark:text-zinc-400 dark:hover:text-white underline">
                Owner / Admin Login &rarr;
              </Link>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
