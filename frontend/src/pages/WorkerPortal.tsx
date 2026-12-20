import React, { useState, useEffect, useMemo } from 'react';
import { Navigate, useNavigate, Link } from 'react-router-dom';
import {
  ScanLine, Search, Plus, Minus, ShoppingBag, Store, LogOut,
  CheckCircle2, AlertCircle, Package, ArrowLeft, History,
  RefreshCw, X, IndianRupee, Tag, Car, Hash, Layers
} from 'lucide-react';
import { useAuthStore } from '../store/useAuthStore';
import { useDataStore } from '../store/useDataStore';
import { useSyncStore } from '../utils/offlineSync';
import { useScanner } from '../hooks/useScanner';
import { MobileScanner } from '../components/scanner/MobileScanner';
import { queueOfflineAdjustment, queueOfflineInvoice } from '../utils/offlineStorage';
import { socket } from '../socket';
import api from '../api';

export default function WorkerPortal() {
  const { user: adminUser, token: adminToken, workerUser, workerToken, logoutWorker, logout: logoutOwner } = useAuthStore();
  const user = workerUser || adminUser;
  const token = workerToken || adminToken;
  const { products, setProducts, loadOfflineData, adjustProductStockLocally } = useDataStore();
  const { isOnline, pendingCount, syncAll, isSyncing } = useSyncStore();
  const navigate = useNavigate();

  const [locations, setLocations] = useState<any[]>([
    { id: 1, name: 'Main Shop', type: 'Branch 1' },
    { id: 2, name: 'Shop 2', type: 'Branch 2' }
  ]);
  const [activeLocationId, setActiveLocationId] = useState<number>(user?.location_id || 1);
  const [activeTab, setActiveTab] = useState<'scan' | 'activity'>('scan');
  const [loading, setLoading] = useState(products.length === 0);

  // Search & Scan state
  const [searchTerm, setSearchTerm] = useState('');
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [selectedProduct, setSelectedProduct] = useState<any | null>(null);
  const [scanError, setScanError] = useState('');

  // Worker Action state
  const [actionMode, setActionMode] = useState<'sell' | 'add' | 'reduce'>('sell');
  const [quantity, setQuantity] = useState<number>(1);
  const [reduceReason, setReduceReason] = useState<string>('Decrease');
  const [addNote, setAddNote] = useState<string>('');
  const [paymentMethod, setPaymentMethod] = useState<string>('Cash');
  const [sellPrice, setSellPrice] = useState<string>('');
  const [customerName, setCustomerName] = useState<string>('');
  const [customerMobile, setCustomerMobile] = useState<string>('');
  const [deductFromLocationId, setDeductFromLocationId] = useState<number | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{ type: 'success' | 'error'; message: string; subtext?: string } | null>(null);

  // Worker's own activity feed
  const [myActivity, setMyActivity] = useState<any[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);

  // Device info & Geo for audit trail
  const [deviceInfo, setDeviceInfo] = useState('Worker Mobile');
  const [geoLoc, setGeoLoc] = useState<string>('');

  useEffect(() => {
    const ua = navigator.userAgent;
    let device = 'Worker Desktop';
    if (/android/i.test(ua)) device = 'Worker Android';
    else if (/iPad|iPhone|iPod/i.test(ua)) device = 'Worker iOS';
    setDeviceInfo(device);

    if ('geolocation' in navigator) {
      navigator.geolocation.getCurrentPosition(
        (pos) => setGeoLoc(`${pos.coords.latitude.toFixed(4)}, ${pos.coords.longitude.toFixed(4)}`),
        () => {}
      );
    }
  }, []);

  const fetchCatalog = async () => {
    try {
      const res = await api.get('/worker/catalog');
      if (res.data?.products) {
        setProducts(res.data.products);
        setSelectedProduct((prev: any) => {
          if (!prev) return null;
          return res.data.products.find((p: any) => p.id === prev.id) || prev;
        });
      }
      if (res.data?.locations && res.data.locations.length > 0) {
        setLocations(res.data.locations);
      }
      if (res.data?.worker?.location_id) {
        setActiveLocationId(res.data.worker.location_id);
      }
    } catch (err) {
      console.warn('Worker catalog fetch failed, loading offline cache:', err);
      await loadOfflineData();
    } finally {
      setLoading(false);
    }
  };

  const fetchMyActivity = async () => {
    setActivityLoading(true);
    try {
      const res = await api.get('/worker/my-activity');
      setMyActivity(res.data || []);
    } catch (err) {
      console.warn('Could not load worker activity:', err);
    } finally {
      setActivityLoading(false);
    }
  };

  useEffect(() => {
    if (!token) return;
    fetchCatalog();
    fetchMyActivity();

    socket.connect();
    socket.on('stock_updated', () => {
      fetchCatalog();
      fetchMyActivity();
    });

    return () => {
      socket.off('stock_updated');
      socket.disconnect();
    };
  }, [token]);

  useEffect(() => {
    if (selectedProduct) {
      setSellPrice(String(selectedProduct.selling_price || 0));
      setQuantity(1);
      setDeductFromLocationId(null);
      setActionFeedback(null);
    }
  }, [selectedProduct?.id]);

  // Helper to get stock for a specific branch
  const getBranchQty = (product: any, locId: number) => {
    const entry = product?.inventory?.find((inv: any) => inv.location_id === locId);
    return entry ? entry.quantity : 0;
  };

  const getTotalQty = (product: any) => {
    return product?.inventory?.reduce((sum: number, inv: any) => sum + (inv.quantity || 0), 0) || 0;
  };

  const handleSelectProduct = (prod: any) => {
    setSelectedProduct(prod);
    setScanError('');
    setSearchTerm('');
    setActionFeedback(null);
  };

  const handleBarcodeLookup = async (rawCode: string) => {
    const clean = rawCode.trim().toLowerCase();
    if (!clean) return;
    setScanError('');

    // Fast local lookup first
    let found = products.find(
      (p) =>
        p.code?.trim().toLowerCase() === clean ||
        p.barcode?.trim().toLowerCase() === clean ||
        p.sku?.trim().toLowerCase() === clean ||
        p.oem_number?.trim().toLowerCase() === clean ||
        p.id?.toString() === clean
    );

    if (!found && navigator.onLine) {
      try {
        const res = await api.get(`/worker/scan/${encodeURIComponent(rawCode.trim())}`);
        found = res.data;
      } catch (e) {
        // not found
      }
    }

    if (found) {
      handleSelectProduct(found);
    } else {
      setScanError(`Item not found for scanned code "${rawCode.trim()}"`);
    }
  };

  // Support physical USB/Bluetooth barcode scanner
  useScanner((scannedCode) => {
    handleBarcodeLookup(scannedCode);
  });

  const searchResults = useMemo(() => {
    const s = searchTerm.trim().toLowerCase();
    if (!s) return [];
    return products
      .filter(
        (p) =>
          p.name?.toLowerCase().includes(s) ||
          p.code?.toLowerCase().includes(s) ||
          p.barcode?.toLowerCase().includes(s) ||
          p.oem_number?.toLowerCase().includes(s) ||
          p.vehicle_compatibility?.toLowerCase().includes(s) ||
          p.brand?.toLowerCase().includes(s)
      )
      .slice(0, 20);
  }, [searchTerm, products]);

  if (!user) {
    return <Navigate to="/worker/login" replace />;
  }

  const currentBranch = locations.find((l) => l.id === activeLocationId) || locations[0];
  const otherBranch = locations.find((l) => l.id !== activeLocationId);
  const currentBranchQty = selectedProduct ? getBranchQty(selectedProduct, activeLocationId) : 0;
  const otherBranchQty = selectedProduct && otherBranch ? getBranchQty(selectedProduct, otherBranch.id) : 0;
  const effectiveSourceLocationId = deductFromLocationId || activeLocationId;

  const handleSubmitAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProduct) return;
    if (!quantity || quantity <= 0) {
      setActionFeedback({ type: 'error', message: 'Enter a valid quantity greater than 0.' });
      return;
    }

    setSubmitting(true);
    setActionFeedback(null);

    const delta = actionMode === 'add' ? quantity : -quantity;

    // Offline fallback
    if (!navigator.onLine) {
      try {
        if (actionMode === 'sell') {
          const unitP = parseFloat(sellPrice) || selectedProduct.selling_price || 0;
          await queueOfflineInvoice({
            customerName: customerName.trim() || 'Walk-in Customer',
            customerMobile: customerMobile.trim() || '0000000000',
            payload: {
              customer_id: 1,
              location_id: activeLocationId,
              items: [{ product_id: selectedProduct.id, quantity, unit_price: unitP, line_total: unitP * quantity }],
              payment_method: paymentMethod,
              paid_amount: paymentMethod === 'Credit' ? 0 : unitP * quantity,
              discount: 0,
              gst_amount: 0
            },
            items: [{ product_id: selectedProduct.id, name: selectedProduct.name, quantity, price: unitP, total: unitP * quantity }],
            grandTotal: unitP * quantity
          });
        } else {
          await queueOfflineAdjustment({
            product_id: selectedProduct.id,
            product_name: selectedProduct.name,
            location_id: effectiveSourceLocationId,
            quantity,
            action: actionMode === 'add' ? 'Increase' : reduceReason,
            reason: actionMode === 'add' ? (addNote || 'Worker Offline Add') : reduceReason
          });
        }
        adjustProductStockLocally(selectedProduct.id, delta);
        await useSyncStore.getState().updatePendingCount();
        setActionFeedback({
          type: 'success',
          message: 'Saved offline! Will sync to main app automatically when online.',
          subtext: `${selectedProduct.name} (${delta > 0 ? '+' : ''}${delta} ${selectedProduct.unit || 'pcs'})`
        });
      } catch (offErr: any) {
        setActionFeedback({ type: 'error', message: offErr.message || 'Offline save failed' });
      } finally {
        setSubmitting(false);
      }
      return;
    }

    try {
      const unitP = parseFloat(sellPrice) || selectedProduct.selling_price || 0;
      const res = await api.post('/worker/action', {
        product_id: selectedProduct.id,
        location_id: activeLocationId,
        stock_source_location_id: effectiveSourceLocationId,
        type: actionMode,
        quantity,
        reason: actionMode === 'add' ? (addNote || 'Added by Worker') : reduceReason,
        customer_name: customerName.trim() || undefined,
        customer_mobile: customerMobile.trim() || undefined,
        payment_method: paymentMethod,
        unit_price: actionMode === 'sell' ? unitP : undefined,
        device_type: deviceInfo,
        geo_location: geoLoc
      });

      if (res.data?.product) {
        setSelectedProduct(res.data.product);
      }
      await fetchCatalog();
      await fetchMyActivity();

      const hist = res.data?.history;
      const inv = res.data?.invoice;

      if (actionMode === 'sell') {
        setActionFeedback({
          type: 'success',
          message: `Sold ${quantity} ${selectedProduct.unit || 'pcs'} for ₹${(unitP * quantity).toLocaleString('en-IN')}!`,
          subtext: `Invoice ${inv?.invoice_number || ''} • Stock: ${hist?.previous_qty} → ${hist?.new_qty} • Reflected in Main App`
        });
        setCustomerName('');
        setCustomerMobile('');
      } else if (actionMode === 'add') {
        setActionFeedback({
          type: 'success',
          message: `Added +${quantity} ${selectedProduct.unit || 'pcs'} to ${currentBranch?.name}!`,
          subtext: `Stock updated: ${hist?.previous_qty} → ${hist?.new_qty} • Reflected in Main App`
        });
        setAddNote('');
      } else {
        setActionFeedback({
          type: 'success',
          message: `Reduced -${quantity} ${selectedProduct.unit || 'pcs'} (${reduceReason})!`,
          subtext: `Stock updated: ${hist?.previous_qty} → ${hist?.new_qty} • Reflected in Main App`
        });
      }
      setQuantity(1);
    } catch (err: any) {
      setActionFeedback({
        type: 'error',
        message: err.response?.data?.error || err.message || 'Action failed. Check stock quantity.'
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogout = () => {
    logoutWorker();
    if (!workerUser && adminUser?.role !== 'Admin') {
      logoutOwner();
    }
    navigate('/worker/login');
  };

  return (
    <div className="min-h-[100dvh] bg-gray-50 dark:bg-zinc-950 flex flex-col font-sans">
      {/* Top App Bar */}
      <header className="sticky top-0 z-30 bg-gradient-to-r from-emerald-700 to-teal-700 text-white shadow-md px-4 py-3">
        <div className="max-w-3xl mx-auto flex items-center justify-between gap-2">
          <div className="flex items-center space-x-2.5 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-white/20 flex items-center justify-center flex-shrink-0">
              <ScanLine className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-sm sm:text-base font-extrabold truncate">Worker Terminal</h1>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-white text-emerald-800 uppercase tracking-wide flex items-center gap-1 flex-shrink-0">
                  <Store className="w-3 h-3" />
                  {currentBranch?.name || `Shop ${activeLocationId}`}
                </span>
              </div>
              <p className="text-[11px] text-emerald-100 truncate">
                {user.name} ({user.role})
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-1.5 flex-shrink-0">
            {/* Branch Switcher ONLY if Admin or unassigned worker */}
            {(user.role === 'Admin' || !user.location_id) && locations.length > 1 && (
              <select
                value={activeLocationId}
                onChange={(e) => setActiveLocationId(Number(e.target.value))}
                className="bg-white/15 border border-white/30 text-white text-xs font-bold rounded-lg px-2 py-1.5 focus:outline-none"
                title="Select Shop Branch"
              >
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id} className="text-gray-900">
                    {loc.name}
                  </option>
                ))}
              </select>
            )}

            {/* Online/Offline Pill */}
            <button
              onClick={() => syncAll()}
              className={`px-2 py-1 rounded-full text-[10px] font-bold flex items-center gap-1 ${
                !isOnline ? 'bg-amber-400 text-amber-950' : pendingCount > 0 ? 'bg-indigo-500 text-white' : 'bg-white/20 text-white'
              }`}
              title="Sync Status"
            >
              <span className={`w-1.5 h-1.5 rounded-full ${isOnline ? 'bg-emerald-300' : 'bg-red-600'}`} />
              <span>{!isOnline ? 'Offline' : isSyncing ? 'Syncing' : pendingCount > 0 ? `${pendingCount} Queued` : 'Live'}</span>
            </button>

            {user.role === 'Admin' && (
              <Link
                to="/worker-activity"
                className="px-2.5 py-1.5 bg-white/15 hover:bg-white/25 rounded-lg text-xs font-bold flex items-center"
                title="Back to Owner Activity Dashboard"
              >
                <ArrowLeft className="w-3.5 h-3.5 mr-1" />
                <span className="hidden sm:inline">Owner App</span>
              </Link>
            )}

            <button
              onClick={handleLogout}
              className="p-2 bg-white/10 hover:bg-red-500/80 rounded-lg transition-colors"
              title="Sign Out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Navigation Tabs (Only 2 focused screens for Workers) */}
      <div className="bg-white dark:bg-zinc-900 border-b border-gray-200 dark:border-zinc-800 px-4">
        <div className="max-w-3xl mx-auto flex space-x-2 py-2">
          <button
            onClick={() => setActiveTab('scan')}
            className={`flex-1 py-2 px-3 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all ${
              activeTab === 'scan'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-gray-600 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-800'
            }`}
          >
            <ScanLine className="w-4 h-4" /> Scan & Handle Stock
          </button>
          <button
            onClick={() => {
              setActiveTab('activity');
              fetchMyActivity();
            }}
            className={`flex-1 py-2 px-3 rounded-xl text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all ${
              activeTab === 'activity'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'text-gray-600 dark:text-zinc-400 hover:bg-gray-100 dark:hover:bg-zinc-800'
            }`}
          >
            <History className="w-4 h-4" /> My Activity ({myActivity.length})
          </button>
        </div>
      </div>

      {/* Main Content */}
      <main className="flex-1 max-w-3xl w-full mx-auto p-4 pb-16 space-y-4">
        {activeTab === 'scan' ? (
          <>
            {/* Scanner + Search Card */}
            <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-800 p-4 shadow-sm space-y-3">
              <button
                type="button"
                onClick={() => setIsCameraOpen(true)}
                className="w-full py-4 px-5 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white rounded-2xl font-extrabold text-base shadow-lg shadow-emerald-600/20 flex items-center justify-center gap-3 active:scale-[0.98] transition-all"
              >
                <ScanLine className="w-6 h-6" />
                TAP TO SCAN ITEM BARCODE / QR
              </button>

              {/* Search by Name / Part No / OEM */}
              <div className="relative">
                <Search className="absolute left-3.5 top-3.5 h-4 w-4 text-gray-400" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && searchTerm.trim()) {
                      e.preventDefault();
                      if (searchResults.length === 1) {
                        handleSelectProduct(searchResults[0]);
                      } else {
                        handleBarcodeLookup(searchTerm);
                      }
                    }
                  }}
                  placeholder="Or type Item Name, Part Code, OEM No..."
                  className="w-full pl-10 pr-10 py-3 rounded-xl border border-gray-300 dark:border-zinc-700 bg-gray-50 dark:bg-zinc-800 text-sm text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
                {searchTerm && (
                  <button
                    onClick={() => setSearchTerm('')}
                    className="absolute right-3 top-3 text-gray-400 hover:text-gray-600"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              {scanError && (
                <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-xs font-medium text-red-600 dark:text-red-400 flex items-center">
                  <AlertCircle className="w-4 h-4 mr-2 flex-shrink-0" />
                  {scanError}
                </div>
              )}

              {/* Search Dropdown Results */}
              {searchResults.length > 0 && (
                <div className="border border-gray-200 dark:border-zinc-700 rounded-xl divide-y divide-gray-100 dark:divide-zinc-800 max-h-64 overflow-y-auto bg-white dark:bg-zinc-800 shadow-lg">
                  {searchResults.map((p) => {
                    const bQty = getBranchQty(p, activeLocationId);
                    const totQty = getTotalQty(p);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleSelectProduct(p)}
                        className="w-full text-left p-3 hover:bg-emerald-50 dark:hover:bg-zinc-700/60 flex items-center justify-between gap-2 transition-colors"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-bold text-gray-900 dark:text-white uppercase truncate">{p.name}</p>
                          <p className="text-xs text-gray-500 dark:text-zinc-400 font-mono truncate">
                            {p.code} {p.oem_number ? `• OEM: ${p.oem_number}` : ''} {p.brand ? `• ${p.brand}` : ''}
                          </p>
                        </div>
                        <div className="text-right flex-shrink-0">
                          <p className="text-sm font-extrabold text-emerald-600 dark:text-emerald-400">₹{p.selling_price}</p>
                          <p className="text-[11px] font-semibold text-gray-500">
                            Shop: {bQty} | All: {totQty}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Selected Product Workspace */}
            {selectedProduct ? (
              <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-md overflow-hidden animate-in fade-in duration-150">
                {/* Item Details Banner */}
                <div className="p-4 sm:p-5 bg-gradient-to-br from-slate-50 to-emerald-50/40 dark:from-zinc-800/70 dark:to-zinc-900 border-b border-gray-200 dark:border-zinc-800">
                  <div className="flex justify-between items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center flex-wrap gap-1.5 mb-1">
                        <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-800 dark:bg-indigo-900/40 dark:text-indigo-300 text-[10px] font-bold uppercase">
                          {selectedProduct.category?.name || 'Spare Part'}
                        </span>
                        {selectedProduct.brand && (
                          <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 text-[10px] font-bold uppercase">
                            {selectedProduct.brand}
                          </span>
                        )}
                      </div>
                      <h2 className="text-lg sm:text-xl font-extrabold text-gray-900 dark:text-white uppercase leading-snug">
                        {selectedProduct.name}
                      </h2>
                    </div>

                    <button
                      onClick={() => setSelectedProduct(null)}
                      className="p-1.5 text-gray-400 hover:text-gray-600 dark:hover:text-white rounded-lg"
                      title="Clear item"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Metadata Chips */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 mt-3 text-xs">
                    <div className="bg-white dark:bg-zinc-800/80 p-2.5 rounded-xl border border-gray-200/80 dark:border-zinc-700/60">
                      <span className="text-[10px] text-gray-400 uppercase font-bold flex items-center gap-1">
                        <Hash className="w-3 h-3" /> Item Code
                      </span>
                      <p className="font-mono font-bold text-gray-900 dark:text-white truncate mt-0.5">
                        {selectedProduct.code}
                      </p>
                    </div>

                    <div className="bg-white dark:bg-zinc-800/80 p-2.5 rounded-xl border border-gray-200/80 dark:border-zinc-700/60">
                      <span className="text-[10px] text-gray-400 uppercase font-bold flex items-center gap-1">
                        <Tag className="w-3 h-3" /> Selling Price
                      </span>
                      <p className="text-base font-extrabold text-emerald-600 dark:text-emerald-400 mt-0.5">
                        ₹ {selectedProduct.selling_price?.toLocaleString('en-IN')}
                      </p>
                    </div>

                    <div className="col-span-2 sm:col-span-1 bg-white dark:bg-zinc-800/80 p-2.5 rounded-xl border border-gray-200/80 dark:border-zinc-700/60">
                      <span className="text-[10px] text-gray-400 uppercase font-bold flex items-center gap-1">
                        <Car className="w-3 h-3" /> OEM / Vehicle
                      </span>
                      <p className="font-medium text-gray-800 dark:text-zinc-200 truncate mt-0.5">
                        {selectedProduct.oem_number || selectedProduct.vehicle_compatibility || 'Universal'}
                      </p>
                    </div>
                  </div>

                  {/* Branch Stock Breakdown */}
                  <div className="grid grid-cols-2 gap-2.5 mt-3">
                    {locations.map((loc) => {
                      const q = getBranchQty(selectedProduct, loc.id);
                      const isMine = loc.id === activeLocationId;
                      return (
                        <div
                          key={loc.id}
                          className={`p-3 rounded-xl border flex items-center justify-between ${
                            isMine
                              ? 'bg-emerald-600 text-white border-emerald-700 shadow-sm'
                              : 'bg-white dark:bg-zinc-800 text-gray-800 dark:text-zinc-200 border-gray-200 dark:border-zinc-700'
                          }`}
                        >
                          <div className="min-w-0">
                            <span className={`text-[10px] font-bold uppercase block ${isMine ? 'text-emerald-100' : 'text-gray-400'}`}>
                              {isMine ? '★ Your Shop' : 'Other Branch'}
                            </span>
                            <span className="text-xs font-bold truncate block">{loc.name}</span>
                          </div>
                          <span className="text-lg font-extrabold ml-2 whitespace-nowrap">
                            {q} <span className="text-[10px] font-normal uppercase">{selectedProduct.unit || 'pcs'}</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Action Feedback Toast */}
                {actionFeedback && (
                  <div
                    className={`mx-4 sm:mx-5 mt-4 p-3.5 rounded-xl border flex items-start gap-2.5 ${
                      actionFeedback.type === 'success'
                        ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-300'
                        : 'bg-red-50 dark:bg-red-950/30 border-red-300 dark:border-red-800 text-red-800 dark:text-red-300'
                    }`}
                  >
                    {actionFeedback.type === 'success' ? (
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0 mt-0.5" />
                    ) : (
                      <AlertCircle className="w-5 h-5 text-red-600 flex-shrink-0 mt-0.5" />
                    )}
                    <div className="text-xs">
                      <p className="font-bold text-sm">{actionFeedback.message}</p>
                      {actionFeedback.subtext && <p className="mt-0.5 opacity-85">{actionFeedback.subtext}</p>}
                    </div>
                  </div>
                )}

                {/* Action Selector Tabs: Sell | Add Qty | Reduce Qty */}
                <div className="p-4 sm:p-5 space-y-4">
                  <div className="grid grid-cols-3 gap-2 bg-gray-100 dark:bg-zinc-800 p-1.5 rounded-2xl">
                    <button
                      type="button"
                      onClick={() => setActionMode('sell')}
                      className={`py-2.5 px-2 rounded-xl text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 transition-all ${
                        actionMode === 'sell'
                          ? 'bg-emerald-600 text-white shadow-md'
                          : 'text-gray-600 dark:text-zinc-400 hover:text-gray-900'
                      }`}
                    >
                      <ShoppingBag className="w-4 h-4" /> Sell Item
                    </button>
                    <button
                      type="button"
                      onClick={() => setActionMode('add')}
                      className={`py-2.5 px-2 rounded-xl text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 transition-all ${
                        actionMode === 'add'
                          ? 'bg-blue-600 text-white shadow-md'
                          : 'text-gray-600 dark:text-zinc-400 hover:text-gray-900'
                      }`}
                    >
                      <Plus className="w-4 h-4" /> Add Qty
                    </button>
                    <button
                      type="button"
                      onClick={() => setActionMode('reduce')}
                      className={`py-2.5 px-2 rounded-xl text-xs sm:text-sm font-extrabold flex items-center justify-center gap-1.5 transition-all ${
                        actionMode === 'reduce'
                          ? 'bg-red-600 text-white shadow-md'
                          : 'text-gray-600 dark:text-zinc-400 hover:text-gray-900'
                      }`}
                    >
                      <Minus className="w-4 h-4" /> Reduce
                    </button>
                  </div>

                  {/* Smart Stock Source Switcher if current branch is empty on Sell/Reduce */}
                  {actionMode !== 'add' && currentBranchQty < quantity && otherBranch && otherBranchQty >= quantity && (
                    <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                      <span className="text-amber-900 dark:text-amber-300 font-medium">
                        <strong>{currentBranch?.name}</strong> shows {currentBranchQty} {selectedProduct.unit || 'pcs'}, while{' '}
                        <strong>{otherBranch.name}</strong> has {otherBranchQty}.
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setDeductFromLocationId(
                            effectiveSourceLocationId === otherBranch.id ? activeLocationId : otherBranch.id
                          )
                        }
                        className={`px-3 py-1.5 rounded-lg font-bold whitespace-nowrap ${
                          effectiveSourceLocationId === otherBranch.id
                            ? 'bg-emerald-600 text-white'
                            : 'bg-amber-600 text-white'
                        }`}
                      >
                        {effectiveSourceLocationId === otherBranch.id
                          ? `✓ Deducting from ${otherBranch.name}`
                          : `Deduct from ${otherBranch.name} instead`}
                      </button>
                    </div>
                  )}

                  {/* Action Form */}
                  <form onSubmit={handleSubmitAction} className="space-y-4">
                    {/* Quantity Stepper */}
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-zinc-400">
                          Quantity ({selectedProduct.unit || 'pcs'})
                        </label>
                        <div className="flex gap-1.5">
                          {[1, 2, 5, 10].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setQuantity(preset)}
                              className={`px-2.5 py-1 rounded-lg text-xs font-bold border ${
                                quantity === preset
                                  ? 'bg-gray-900 text-white border-gray-900 dark:bg-white dark:text-black'
                                  : 'bg-gray-50 text-gray-700 border-gray-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700'
                              }`}
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                          className="w-12 h-12 rounded-xl bg-gray-100 dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 flex items-center justify-center text-gray-800 dark:text-white font-bold active:scale-95"
                        >
                          <Minus className="w-5 h-5" />
                        </button>
                        <input
                          type="number"
                          min="1"
                          required
                          value={quantity}
                          onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))}
                          className="flex-1 h-12 text-center text-2xl font-extrabold rounded-xl border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                        />
                        <button
                          type="button"
                          onClick={() => setQuantity((q) => q + 1)}
                          className="w-12 h-12 rounded-xl bg-gray-100 dark:bg-zinc-800 border border-gray-300 dark:border-zinc-700 flex items-center justify-center text-gray-800 dark:text-white font-bold active:scale-95"
                        >
                          <Plus className="w-5 h-5" />
                        </button>
                      </div>
                    </div>

                    {/* Sell Mode Fields */}
                    {actionMode === 'sell' && (
                      <div className="space-y-3 bg-emerald-50/50 dark:bg-emerald-950/10 p-3.5 rounded-xl border border-emerald-100 dark:border-emerald-900/40">
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-[11px] font-bold uppercase text-gray-600 dark:text-zinc-400 mb-1">
                              Unit Price (₹)
                            </label>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              value={sellPrice}
                              onChange={(e) => setSellPrice(e.target.value)}
                              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm font-bold text-gray-900 dark:text-white"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-bold uppercase text-gray-600 dark:text-zinc-400 mb-1">
                              Payment Mode
                            </label>
                            <select
                              value={paymentMethod}
                              onChange={(e) => setPaymentMethod(e.target.value)}
                              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm font-bold text-gray-900 dark:text-white"
                            >
                              <option value="Cash">Cash</option>
                              <option value="UPI">UPI / GPay / PhonePe</option>
                              <option value="Card">Card</option>
                              <option value="Credit">Credit (Udhaar)</option>
                            </select>
                          </div>
                        </div>

                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-[11px] font-bold uppercase text-gray-600 dark:text-zinc-400 mb-1">
                              Customer Name (Optional)
                            </label>
                            <input
                              type="text"
                              placeholder="Walk-in Customer"
                              value={customerName}
                              onChange={(e) => setCustomerName(e.target.value)}
                              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs text-gray-900 dark:text-white"
                            />
                          </div>
                          <div>
                            <label className="block text-[11px] font-bold uppercase text-gray-600 dark:text-zinc-400 mb-1">
                              Mobile (Optional)
                            </label>
                            <input
                              type="tel"
                              placeholder="10-digit mobile"
                              value={customerMobile}
                              onChange={(e) => setCustomerMobile(e.target.value)}
                              className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs text-gray-900 dark:text-white"
                            />
                          </div>
                        </div>

                        <div className="flex justify-between items-center pt-2 border-t border-emerald-200/70 dark:border-emerald-900/40">
                          <span className="text-xs font-bold text-gray-600 dark:text-zinc-300">Total Sale Amount:</span>
                          <span className="text-xl font-extrabold text-emerald-700 dark:text-emerald-400">
                            ₹ {((parseFloat(sellPrice) || 0) * quantity).toLocaleString('en-IN')}
                          </span>
                        </div>
                      </div>
                    )}

                    {/* Add Mode Fields */}
                    {actionMode === 'add' && (
                      <div>
                        <label className="block text-xs font-bold uppercase text-gray-600 dark:text-zinc-400 mb-1">
                          Reason / Note (Optional)
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. New stock arrived / Returned item / Count fix"
                          value={addNote}
                          onChange={(e) => setAddNote(e.target.value)}
                          className="w-full px-3.5 py-2.5 rounded-xl border border-gray-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-sm text-gray-900 dark:text-white"
                        />
                      </div>
                    )}

                    {/* Reduce Mode Fields */}
                    {actionMode === 'reduce' && (
                      <div>
                        <label className="block text-xs font-bold uppercase text-gray-600 dark:text-zinc-400 mb-1">
                          Reason for Reducing Stock
                        </label>
                        <div className="grid grid-cols-3 gap-2">
                          {[
                            { val: 'Decrease', label: 'Used / Removed' },
                            { val: 'Damaged', label: 'Damaged' },
                            { val: 'Missing', label: 'Missing / Lost' }
                          ].map((opt) => (
                            <button
                              key={opt.val}
                              type="button"
                              onClick={() => setReduceReason(opt.val)}
                              className={`py-2 px-2 rounded-xl text-xs font-bold border transition-colors ${
                                reduceReason === opt.val
                                  ? 'bg-red-600 text-white border-red-600'
                                  : 'bg-white dark:bg-zinc-800 text-gray-700 dark:text-zinc-300 border-gray-300 dark:border-zinc-700'
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Primary Submit Button */}
                    <button
                      type="submit"
                      disabled={submitting}
                      className={`w-full py-3.5 px-5 rounded-2xl text-white font-extrabold text-sm sm:text-base shadow-lg transition-all active:scale-[0.98] disabled:opacity-50 ${
                        actionMode === 'sell'
                          ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-600/20'
                          : actionMode === 'add'
                          ? 'bg-blue-600 hover:bg-blue-700 shadow-blue-600/20'
                          : 'bg-red-600 hover:bg-red-700 shadow-red-600/20'
                      }`}
                    >
                      {submitting
                        ? 'Updating Main App...'
                        : actionMode === 'sell'
                        ? `Confirm Sale (₹${((parseFloat(sellPrice) || 0) * quantity).toLocaleString('en-IN')})`
                        : actionMode === 'add'
                        ? `Add +${quantity} to ${currentBranch?.name || 'Stock'}`
                        : `Reduce -${quantity} (${reduceReason})`}
                    </button>
                  </form>
                </div>
              </div>
            ) : (
              /* Empty Prompt When No Item Selected Yet */
              <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-dashed border-gray-300 dark:border-zinc-700 p-8 text-center space-y-3">
                <div className="w-14 h-14 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
                  <Package className="w-7 h-7" />
                </div>
                <h3 className="text-base font-bold text-gray-900 dark:text-white">
                  {loading ? 'Loading shop catalog...' : `Ready at ${currentBranch?.name || 'Your Shop'}`}
                </h3>
                <p className="text-xs text-gray-500 dark:text-zinc-400 max-w-sm mx-auto">
                  Scan any item barcode/QR code or search above to check selling price, branch stock, add/reduce quantity, or record a sale. Every change updates the main BillBook app immediately.
                </p>
              </div>
            )}
          </>
        ) : (
          /* TAB 2: MY SHIFT ACTIVITY */
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm overflow-hidden">
            <div className="p-4 border-b border-gray-200 dark:border-zinc-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">My Recent Actions</h3>
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  Logged automatically for {currentBranch?.name}
                </p>
              </div>
              <button
                onClick={fetchMyActivity}
                className="p-2 rounded-lg border border-gray-200 dark:border-zinc-700 text-gray-600 dark:text-zinc-300 hover:bg-gray-50 dark:hover:bg-zinc-800"
              >
                <RefreshCw className={`w-4 h-4 ${activityLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {activityLoading && myActivity.length === 0 ? (
              <div className="p-8 text-center text-sm text-gray-500">Loading your activity...</div>
            ) : myActivity.length === 0 ? (
              <div className="p-8 text-center text-sm text-gray-500">
                No actions recorded yet. Scan an item to add, reduce, or sell!
              </div>
            ) : (
              <div className="divide-y divide-gray-100 dark:divide-zinc-800">
                {myActivity.map((act) => {
                  const isSold = act.action === 'Sold';
                  const isAdd = ['Increase', 'Added', 'Purchase'].includes(act.action);
                  return (
                    <div key={act.id} className="p-3.5 flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 mb-0.5">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-extrabold uppercase ${
                              isSold
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                                : isAdd
                                ? 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300'
                                : 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300'
                            }`}
                          >
                            {act.action}
                          </span>
                          <span className="text-[11px] font-medium text-gray-500 dark:text-zinc-400">
                            {act.location?.name || 'Shop'}
                          </span>
                          <span className="text-[11px] text-gray-400">
                            {new Date(act.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                        <p className="text-sm font-bold text-gray-900 dark:text-white uppercase truncate">
                          {act.product?.name || `Product #${act.product_id}`}
                        </p>
                        {act.notes && <p className="text-[11px] text-gray-500 truncate">{act.notes}</p>}
                      </div>

                      <div className="text-right flex-shrink-0">
                        <p
                          className={`text-sm font-extrabold ${
                            isAdd ? 'text-blue-600' : isSold ? 'text-emerald-600' : 'text-red-600'
                          }`}
                        >
                          {isAdd ? `+${act.quantity}` : `-${act.quantity}`} {act.product?.unit || 'pcs'}
                        </p>
                        <p className="text-[11px] text-gray-400">
                          Stock: {act.previous_qty} &rarr; {act.new_qty}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Camera Barcode Scanner */}
      {isCameraOpen && (
        <MobileScanner
          onClose={() => setIsCameraOpen(false)}
          onScan={(code) => {
            setIsCameraOpen(false);
            handleBarcodeLookup(code);
          }}
        />
      )}
    </div>
  );
}
