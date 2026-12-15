import React, { useState, useEffect } from 'react';
import api from '../api';
import { UserPlus, Trash2, Shield, User as UserIcon, Store, Smartphone, Send } from 'lucide-react';
import { useAuthStore } from '../store/useAuthStore';

export default function Employees() {
  const [employees, setEmployees] = useState<any[]>([]);
  const [locations, setLocations] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const { user: currentUser } = useAuthStore();

  // Form State
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState('Worker');
  const [locationId, setLocationId] = useState<string>('1');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchData();
  }, []);

  const fetchData = async () => {
    try {
      const [empRes, locRes] = await Promise.all([
        api.get('/employees'),
        api.get('/inventory/locations')
      ]);
      setEmployees(empRes.data || []);
      setLocations(locRes.data || []);
      if (locRes.data?.length > 0 && !locationId) {
        setLocationId(String(locRes.data[0].id));
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setError('');

    try {
      await api.post('/employees', {
        name,
        email,
        password,
        role,
        location_id: role === 'Admin' ? null : (Number(locationId) || 1)
      });
      fetchData();
      setName('');
      setEmail('');
      setPassword('');
      setRole('Worker');
    } catch (err: any) {
      setError(err.response?.data?.error || 'Failed to add employee');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleBranchChange = async (empId: number, newLocId: string) => {
    try {
      await api.put(`/employees/${empId}`, {
        location_id: newLocId ? Number(newLocId) : null
      });
      fetchData();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to update branch');
    }
  };

  const handleDelete = async (id: number) => {
    if (!window.confirm('Are you sure you want to delete this user?')) return;
    try {
      await api.delete(`/employees/${id}`);
      fetchData();
    } catch (err: any) {
      alert(err.response?.data?.error || 'Failed to delete employee');
    }
  };

  const handleShareWorkerApp = () => {
    const workerUrl = `${window.location.origin}/worker/login`;
    const msg = `*Panchawati Worker App*\nLogin here on your shop phone:\n${workerUrl}`;
    window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, '_blank');
  };

  if (currentUser?.role !== 'Admin') {
    return (
      <div className="p-8 flex items-center justify-center h-full">
        <div className="text-center">
          <Shield className="h-16 w-16 text-red-500 mx-auto mb-4" />
          <h2 className="text-2xl font-bold text-gray-900 dark:text-white">Access Denied</h2>
          <p className="text-gray-500 dark:text-zinc-400 mt-2">Only Admins can manage employees and branch workers.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-8 space-y-6 pb-24 md:pb-8">
      {/* Worker App Info Banner */}
      <div className="bg-gradient-to-r from-emerald-600 to-teal-600 rounded-2xl p-4 sm:p-5 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-md">
        <div className="flex items-start sm:items-center gap-3">
          <div className="p-2.5 bg-white/20 rounded-xl">
            <Smartphone className="w-6 h-6" />
          </div>
          <div>
            <h3 className="font-extrabold text-base">Worker App Login Portal (2 Branches)</h3>
            <p className="text-xs text-emerald-100">
              Workers assigned below automatically open the Worker Scanner Terminal at{' '}
              <span className="font-mono font-bold underline">{window.location.origin}/worker/login</span>
            </p>
          </div>
        </div>
        <button
          onClick={handleShareWorkerApp}
          className="px-4 py-2 bg-white text-emerald-800 rounded-xl text-xs font-extrabold flex items-center justify-center shadow-sm hover:bg-emerald-50 whitespace-nowrap"
        >
          <Send className="w-3.5 h-3.5 mr-1.5" /> Share Worker Link
        </button>
      </div>

      <div className="flex flex-col md:flex-row gap-6">
        {/* Add Employee Form */}
        <div className="w-full md:w-1/3 flex flex-col gap-6">
          <div className="bg-white dark:bg-zinc-900 p-6 rounded-xl border border-gray-200 dark:border-zinc-800 shadow-sm">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white mb-4 flex items-center">
              <UserPlus className="mr-2 h-5 w-5 text-indigo-500" />
              Add Worker / Staff
            </h3>

            {error && <div className="mb-4 p-3 bg-red-50 text-red-600 rounded-lg text-sm">{error}</div>}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Full Name *</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Ramesh (Shop 2)"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full p-2.5 border border-gray-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-gray-900 dark:text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                  Username or Email (Login ID) *
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. worker3 or ramesh@panchawati.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full p-2.5 border border-gray-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-gray-900 dark:text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Password *</label>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full p-2.5 border border-gray-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-gray-900 dark:text-white text-sm"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Role *</label>
                <select
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                  className="w-full p-2.5 border border-gray-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-gray-900 dark:text-white text-sm"
                >
                  <option value="Worker">Worker (Only Scan, Price, Add/Reduce & Sell)</option>
                  <option value="Staff">Staff (Worker Portal Access)</option>
                  <option value="Admin">Admin (Full Owner Access)</option>
                </select>
              </div>
              {role !== 'Admin' && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    Assigned Shop / Branch *
                  </label>
                  <select
                    value={locationId}
                    onChange={(e) => setLocationId(e.target.value)}
                    className="w-full p-2.5 border border-gray-300 dark:border-zinc-700 rounded-lg bg-white dark:bg-zinc-800 text-gray-900 dark:text-white text-sm font-semibold"
                  >
                    {locations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name} (Branch #{loc.id})
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 px-4 rounded-lg transition-colors text-sm"
              >
                {isSubmitting ? 'Creating...' : 'Create Account'}
              </button>
            </form>
          </div>
        </div>

        {/* Employees List */}
        <div className="w-full md:w-2/3 flex flex-col">
          <div className="bg-white dark:bg-zinc-900 rounded-xl border border-gray-200 dark:border-zinc-800 shadow-sm flex-1 overflow-hidden flex flex-col">
            <div className="p-4 border-b border-gray-200 dark:border-zinc-800 bg-gray-50 dark:bg-zinc-900/50 flex justify-between items-center">
              <h3 className="text-lg font-bold text-gray-900 dark:text-white">Active Accounts & Branch Workers</h3>
              <span className="text-xs text-gray-500">{employees.length} total users</span>
            </div>

            <div className="flex-1 overflow-auto p-4">
              {loading ? (
                <p className="text-center text-gray-500">Loading...</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {employees.map((emp) => (
                    <div
                      key={emp.id}
                      className="p-4 border border-gray-200 dark:border-zinc-700 rounded-xl flex flex-col justify-between gap-3 bg-white dark:bg-zinc-800/50"
                    >
                      <div className="flex items-start justify-between">
                        <div className="flex items-center space-x-3">
                          <div
                            className={`p-2.5 rounded-full ${
                              emp.role === 'Admin'
                                ? 'bg-indigo-100 text-indigo-600 dark:bg-indigo-900/30 dark:text-indigo-400'
                                : 'bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400'
                            }`}
                          >
                            {emp.role === 'Admin' ? <Shield size={18} /> : <UserIcon size={18} />}
                          </div>
                          <div>
                            <h4 className="font-bold text-gray-900 dark:text-white text-sm">{emp.name}</h4>
                            <p className="text-xs font-mono text-gray-500 dark:text-zinc-400">{emp.email}</p>
                            <span
                              className={`inline-block mt-1 px-2 py-0.5 text-[10px] font-bold uppercase rounded-full ${
                                emp.role === 'Admin'
                                  ? 'bg-indigo-100 text-indigo-800'
                                  : 'bg-emerald-100 text-emerald-800'
                              }`}
                            >
                              {emp.role}
                            </span>
                          </div>
                        </div>
                        {currentUser?.id !== emp.id && (
                          <button
                            onClick={() => handleDelete(emp.id)}
                            className="p-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg"
                          >
                            <Trash2 size={16} />
                          </button>
                        )}
                      </div>

                      {emp.role !== 'Admin' && (
                        <div className="pt-2 border-t border-gray-100 dark:border-zinc-700/60 flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-gray-500 flex items-center">
                            <Store className="w-3.5 h-3.5 mr-1 text-emerald-600" /> Branch:
                          </span>
                          <select
                            value={emp.location_id || ''}
                            onChange={(e) => handleBranchChange(emp.id, e.target.value)}
                            className="px-2 py-1 text-xs font-bold border border-gray-200 dark:border-zinc-700 rounded-lg bg-gray-50 dark:bg-zinc-800 dark:text-white"
                          >
                            <option value="">Unassigned (Can switch)</option>
                            {locations.map((loc) => (
                              <option key={loc.id} value={loc.id}>
                                {loc.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
