import React, { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Sparkles,
  Upload,
  Camera,
  FileText,
  CheckCircle2,
  AlertTriangle,
  Printer,
  ArrowLeft,
  ArrowRight,
  Key,
  Trash2,
  Plus,
  Search,
  Link2,
  Unlink,
  Loader2,
  ShieldCheck,
  PackageCheck,
  Eye,
  ClipboardPaste,
  RefreshCw,
  Building2,
  Check,
  X
} from 'lucide-react';
import api from '../api';
import { useDataStore } from '../store/useDataStore';
import BatchBarcodeModal from '../components/BatchBarcodeModal';
import {
  enhanceImageForScan,
  extractFromPdfFile,
  runEnhancedTesseractOcr
} from '../utils/invoiceExtractor';

interface AuditReport {
  passes_run: number;
  serial_gaps: number[];
  missing_count: number;
  bad_math_rows: number;
  avg_confidence: number;
}

interface SuggestedMatch {
  id: number;
  name: string;
  code: string;
  oem_number?: string;
  selling_price: number;
  purchase_price: number;
  current_stock: number;
  similarity: number;
}

interface ScannedItem {
  temp_id: number;
  sr_no?: number | null;
  included: boolean;
  part_number: string;
  description: string;
  brand?: string;
  hsn_code?: string;
  quantity: number;
  purchase_rate: number;
  gst_percent?: number;
  mrp?: number | null;
  selling_price: number;
  line_total: number;
  is_new: boolean;
  matched_product_id?: number | null;
  matched_product_name?: string | null;
  matched_product_code?: string | null;
  current_stock: number;
  all_branches_stock?: number;
  new_stock: number;
  match_confidence?: number;
  match_reason?: string;
  math_ok?: boolean;
  suggested_matches?: SuggestedMatch[];
}

interface CommittedItem {
  id: number;
  name: string;
  code: string;
  part_number?: string;
  brand?: string;
  is_new: boolean;
  previous_stock: number;
  quantity: number;
  new_stock: number;
  purchase_price: number;
  selling_price: number;
  line_total: number;
  selectedForPrint: boolean;
  printQty: number;
}

interface CompletedSummary {
  purchase_bill_id: number;
  invoice_number: string;
  supplier_name: string;
  location_name: string;
  total_amount: number;
  items: CommittedItem[];
}

export default function BillScannerDashboard() {
  const navigate = useNavigate();
  const { products: storeProducts, setProducts } = useDataStore();

  const [step, setStep] = useState<'upload' | 'scanning' | 'verify' | 'completed'>('upload');
  const [scanMode, setScanMode] = useState<'file' | 'text'>('file');
  const [pastedText, setPastedText] = useState('');

  // Config & Locations
  const [geminiApiKey, setGeminiApiKey] = useState(localStorage.getItem('gemini_api_key') || '');
  const [openAiApiKey, setOpenAiApiKey] = useState(localStorage.getItem('openai_api_key') || '');
  const [showApiKeyDrawer, setShowApiKeyDrawer] = useState(false);
  const [locations, setLocations] = useState<{ id: number; name: string }[]>([]);
  const [selectedLocationId, setSelectedLocationId] = useState<number>(1);
  const [catalogProducts, setCatalogProducts] = useState<any[]>(storeProducts || []);
  const [recentBills, setRecentBills] = useState<any[]>([]);

  // Scanning status
  const [scanStatusText, setScanStatusText] = useState('Uploading & reading bill...');
  const [ocrProgress, setOcrProgress] = useState<number | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewPageCount, setPreviewPageCount] = useState(1);
  const [showImagePreview, setShowImagePreview] = useState(true);
  const [error, setError] = useState('');
  const [scanEngineUsed, setScanEngineUsed] = useState('');
  const [auditReport, setAuditReport] = useState<AuditReport | null>(null);

  // Parsed Invoice Data (Stage 3)
  const [supplierName, setSupplierName] = useState('');
  const [supplierGst, setSupplierGst] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [grandTotal, setGrandTotal] = useState(0);
  const [isMathVerified, setIsMathVerified] = useState(true);
  const [items, setItems] = useState<ScannedItem[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Inline product linker state
  const [linkingIndex, setLinkingIndex] = useState<number | null>(null);
  const [linkSearch, setLinkSearch] = useState('');

  // Stage 4: Completed Cross-Check & Permission
  const [completedSummary, setCompletedSummary] = useState<CompletedSummary | null>(null);
  const [printPermissionDecision, setPrintPermissionDecision] = useState<'pending' | 'approved' | 'skipped'>('pending');
  const [isBatchBarcodeOpen, setIsBatchBarcodeOpen] = useState(false);
  const [barcodeItemsToPrint, setBarcodeItemsToPrint] = useState<any[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetchDashboardMeta();
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, []);

  const fetchDashboardMeta = async () => {
    try {
      const [locRes, billRes, prodRes] = await Promise.all([
        api.get('/inventory/locations'),
        api.get('/purchases/bills'),
        api.get('/inventory/products')
      ]);
      if (Array.isArray(locRes.data) && locRes.data.length > 0) {
        setLocations(locRes.data);
        setSelectedLocationId((prev) =>
          locRes.data.some((l: any) => l.id === prev) ? prev : locRes.data[0].id
        );
      }
      if (Array.isArray(billRes.data)) {
        setRecentBills(billRes.data);
      }
      if (Array.isArray(prodRes.data)) {
        setCatalogProducts(prodRes.data);
        setProducts(prodRes.data);
      }
    } catch (err) {
      console.error('Failed to load scanner dashboard metadata:', err);
    }
  };

  const handleSaveApiKey = () => {
    localStorage.setItem('gemini_api_key', geminiApiKey.trim());
    localStorage.setItem('openai_api_key', openAiApiKey.trim());
    setShowApiKeyDrawer(false);
  };

  const applyScannedPayload = (data: any) => {
    setScanEngineUsed(data.scan_engine || '');
    setAuditReport(data.audit_report || null);
    setSupplierName(data.supplier_name || 'Wholesale Supplier');
    setSupplierGst(data.supplier_gst || '');
    setInvoiceNumber(data.invoice_number || `INV-${Date.now().toString().slice(-6)}`);
    setInvoiceDate(data.invoice_date || new Date().toISOString().split('T')[0]);
    setGrandTotal(Number(data.grand_total) || 0);
    setIsMathVerified(Boolean(data.is_math_verified));
    setItems(
      (data.items || []).map((it: any) => ({
        ...it,
        included: true
      }))
    );
    setStep('verify');
  };

  const handleStartScan = async (selectedFiles: File[] | null, isDemo = false, textOverride = '') => {
    setError('');
    setOcrProgress(null);
    setAuditReport(null);
    setStep('scanning');
    setScanStatusText(
      isDemo
        ? 'Loading sample automobile spares invoice...'
        : textOverride
        ? 'Parsing & matching bill lines against inventory...'
        : 'Enhancing bill & running 2-Pass AI extraction...'
    );

    const hasAiKey = Boolean(geminiApiKey.trim() || openAiApiKey.trim());
    let uploadFiles: File[] = [];
    let pdfDigitalText = '';
    let hasPdfDigital = false;

    try {
      if (selectedFiles && selectedFiles.length > 0) {
        const pdfFile = selectedFiles.find(
          (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
        );

        if (pdfFile) {
          setScanStatusText('Extracting exact table text & pages from PDF...');
          const pdfRes = await extractFromPdfFile(pdfFile);
          pdfDigitalText = pdfRes.digitalText;
          hasPdfDigital = pdfRes.hasDigitalText;

          // If digital PDF & no custom AI key, go straight to exact PDF vector parser!
          if (hasPdfDigital && !hasAiKey) {
            if (pdfRes.renderedImages[0]) {
              if (previewUrl) URL.revokeObjectURL(previewUrl);
              setPreviewUrl(URL.createObjectURL(pdfRes.renderedImages[0]));
              setPreviewPageCount(pdfRes.renderedImages.length);
              setShowImagePreview(true);
            }
            const form = new FormData();
            form.append('rawText', pdfDigitalText);
            form.append('sourceHint', 'pdf-vector');
            form.append('location_id', String(selectedLocationId));
            const res = await api.post('/purchases/scan-bill', form);
            applyScannedPayload(res.data);
            return;
          }

          uploadFiles = pdfRes.renderedImages.length > 0 ? pdfRes.renderedImages : [pdfFile];
        } else {
          setScanStatusText('Enhancing bill photo sharpness & contrast...');
          uploadFiles = await Promise.all(selectedFiles.map((f) => enhanceImageForScan(f, false)));
        }

        const firstPreview = uploadFiles.find((f) => f.type.startsWith('image/')) || selectedFiles[0];
        if (firstPreview && firstPreview.type.startsWith('image/')) {
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          setPreviewUrl(URL.createObjectURL(firstPreview));
          setPreviewPageCount(uploadFiles.length);
          setShowImagePreview(true);
        } else {
          setPreviewUrl(null);
          setPreviewPageCount(1);
        }
      } else {
        setPreviewUrl(null);
        setPreviewPageCount(1);
      }

      setScanStatusText(
        isDemo
          ? 'Loading sample automobile spares invoice...'
          : textOverride
          ? 'Parsing & matching bill lines against inventory...'
          : 'Analyzing bill & running 2-Pass self-audit...'
      );

      const formData = new FormData();
      for (const uf of uploadFiles) {
        formData.append('billFiles', uf);
      }
      if (isDemo) formData.append('isDemo', 'true');
      if (textOverride) formData.append('rawText', textOverride);
      formData.append('location_id', String(selectedLocationId));

      const headers: any = { 'Content-Type': 'multipart/form-data' };
      if (geminiApiKey.trim()) headers['x-gemini-api-key'] = geminiApiKey.trim();
      if (openAiApiKey.trim()) headers['x-openai-api-key'] = openAiApiKey.trim();

      const res = await api.post('/purchases/scan-bill', formData, { headers });
      applyScannedPayload(res.data);
    } catch (err: any) {
      const msg = err.response?.data?.error || err.message || '';
      const needsFallback =
        uploadFiles.length > 0 &&
        !textOverride &&
        !isDemo &&
        /api key|not configured|invalid/i.test(msg);

      if (needsFallback) {
        try {
          if (hasPdfDigital && pdfDigitalText.trim()) {
            const pdfForm = new FormData();
            pdfForm.append('rawText', pdfDigitalText);
            pdfForm.append('sourceHint', 'pdf-vector');
            pdfForm.append('location_id', String(selectedLocationId));
            const pdfFallbackRes = await api.post('/purchases/scan-bill', pdfForm);
            applyScannedPayload(pdfFallbackRes.data);
            return;
          }

          const imagePages = uploadFiles.filter((f) => f.type.startsWith('image/'));
          if (imagePages.length > 0) {
            setScanStatusText('Running high-contrast Table OCR on bill photo...');
            setOcrProgress(0);
            const ocrText = await runEnhancedTesseractOcr(imagePages, (pct) => setOcrProgress(pct));
            setOcrProgress(null);
            if (ocrText.trim().length > 10) {
              setScanStatusText('Matching extracted OCR rows with catalog...');
              const fallbackForm = new FormData();
              fallbackForm.append('rawText', ocrText);
              fallbackForm.append('sourceHint', 'ocr-enhanced');
              fallbackForm.append('location_id', String(selectedLocationId));
              const fallbackRes = await api.post('/purchases/scan-bill', fallbackForm);
              applyScannedPayload(fallbackRes.data);
              return;
            }
          }
        } catch (ocrErr: any) {
          console.error('OCR/PDF fallback failed:', ocrErr);
        }
      }

      console.error('Scan bill error:', err);
      setError(msg || 'Failed to scan purchase bill. Please try again.');
      setStep('upload');
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      handleStartScan(Array.from(e.target.files), false);
      e.target.value = '';
    }
  };

  const handleItemChange = (index: number, field: keyof ScannedItem, val: any) => {
    setItems((prev) => {
      const copy = [...prev];
      const next = { ...copy[index], [field]: val };
      if (field === 'quantity' || field === 'purchase_rate') {
        const q = field === 'quantity' ? Math.max(1, Number(val) || 1) : next.quantity;
        const r = field === 'purchase_rate' ? Math.max(0, Number(val) || 0) : next.purchase_rate;
        next.quantity = q;
        next.purchase_rate = r;
        next.line_total = Math.round(q * r * 100) / 100;
        next.new_stock = (next.current_stock || 0) + q;
        next.math_ok = true;
        if (field === 'purchase_rate' && next.is_new) {
          next.selling_price = Math.round(r * 1.25);
        }
      }
      copy[index] = next;
      return copy;
    });
  };

  const handleLinkExistingProduct = (index: number, prod: any) => {
    const branchInv = prod.inventory?.find((inv: any) => inv.location_id === selectedLocationId);
    const branchQty = branchInv ? branchInv.quantity : 0;

    setItems((prev) => {
      const copy = [...prev];
      const current = copy[index];
      copy[index] = {
        ...current,
        is_new: false,
        matched_product_id: prod.id,
        matched_product_name: prod.name,
        matched_product_code: prod.code,
        part_number: prod.code || current.part_number,
        current_stock: branchQty,
        new_stock: branchQty + (current.quantity || 1),
        selling_price: prod.selling_price > current.purchase_rate ? prod.selling_price : current.selling_price,
        match_confidence: 100,
        match_reason: 'Manually Verified Link'
      };
      return copy;
    });
    setLinkingIndex(null);
    setLinkSearch('');
  };

  const handleUnlinkToNew = (index: number) => {
    setItems((prev) => {
      const copy = [...prev];
      const current = copy[index];
      copy[index] = {
        ...current,
        is_new: true,
        matched_product_id: null,
        matched_product_name: null,
        matched_product_code: null,
        current_stock: 0,
        new_stock: current.quantity || 1,
        match_reason: 'Marked as New Part'
      };
      return copy;
    });
  };

  const handleAddEmptyRow = () => {
    setItems((prev) => [
      ...prev,
      {
        temp_id: Date.now(),
        included: true,
        part_number: `PART-${Date.now().toString().slice(-4)}`,
        description: 'NEW SPARE PART',
        brand: '',
        hsn_code: '8708',
        quantity: 1,
        purchase_rate: 0,
        gst_percent: 18,
        selling_price: 0,
        line_total: 0,
        is_new: true,
        matched_product_id: null,
        current_stock: 0,
        new_stock: 1,
        match_confidence: 100,
        match_reason: 'Manual Entry',
        math_ok: true
      }
    ]);
  };

  const handleDeleteItem = (index: number) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  const includedItems = items.filter((it) => it.included);
  const computedTotal = includedItems.reduce((acc, it) => acc + (it.quantity || 1) * (it.purchase_rate || 0), 0);
  const totalAddedPieces = includedItems.reduce((acc, it) => acc + (it.quantity || 0), 0);
  const existingCount = includedItems.filter((it) => !it.is_new).length;
  const newCount = includedItems.filter((it) => it.is_new).length;

  const handleCommitStock = async () => {
    if (includedItems.length === 0) {
      setError('Select at least one item to add to stock.');
      return;
    }
    setIsSubmitting(true);
    setError('');

    try {
      const res = await api.post('/purchases/commit-inward-stock', {
        supplier_name: supplierName,
        invoice_number: invoiceNumber,
        invoice_date: invoiceDate,
        location_id: selectedLocationId,
        items: includedItems
      });

      const responseData = res.data;
      const committedList: CommittedItem[] = (responseData.items || []).map((it: any) => ({
        ...it,
        selectedForPrint: true,
        printQty: it.quantity || 1
      }));

      setCompletedSummary({
        purchase_bill_id: responseData.purchase_bill_id,
        invoice_number: responseData.invoice_number || invoiceNumber,
        supplier_name: responseData.supplier_name || supplierName,
        location_name: responseData.location_name || activeLocationName,
        total_amount: responseData.total_amount || computedTotal,
        items: committedList
      });
      setPrintPermissionDecision('pending');
      setStep('completed');
      fetchDashboardMeta();
    } catch (err: any) {
      console.error('Commit inward stock error:', err);
      setError(err.response?.data?.error || 'Failed to save items to inventory.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleToggleCompletedPrintItem = (idx: number) => {
    if (!completedSummary) return;
    setCompletedSummary({
      ...completedSummary,
      items: completedSummary.items.map((it, i) =>
        i === idx ? { ...it, selectedForPrint: !it.selectedForPrint } : it
      )
    });
  };

  const handleCompletedPrintQtyChange = (idx: number, val: number) => {
    if (!completedSummary) return;
    setCompletedSummary({
      ...completedSummary,
      items: completedSummary.items.map((it, i) =>
        i === idx ? { ...it, printQty: Math.max(1, val || 1) } : it
      )
    });
  };

  const handleApproveAndPrintBarcodes = () => {
    if (!completedSummary) return;
    const selected = completedSummary.items.filter((it) => it.selectedForPrint);
    if (selected.length === 0) {
      setError('Select at least one part above to print barcodes.');
      return;
    }
    setError('');
    setBarcodeItemsToPrint(
      selected.map((it) => ({
        id: it.id,
        name: it.name,
        code: it.code,
        quantity: it.quantity,
        print_count: it.printQty,
        selling_price: it.selling_price,
        purchase_price: it.purchase_price
      }))
    );
    setPrintPermissionDecision('approved');
    setIsBatchBarcodeOpen(true);
  };

  const handleResetToUpload = () => {
    setStep('upload');
    setItems([]);
    setCompletedSummary(null);
    setPrintPermissionDecision('pending');
    setError('');
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
  };

  const handleReprintFromHistory = (bill: any) => {
    if (!bill.items || bill.items.length === 0) return;
    const mapped: CommittedItem[] = bill.items.map((bi: any) => ({
      id: bi.product?.id || bi.product_id,
      name: bi.product?.name || `Item #${bi.product_id}`,
      code: bi.product?.code || `ID-${bi.product_id}`,
      is_new: false,
      previous_stock: 0,
      quantity: bi.quantity || 1,
      new_stock: bi.quantity || 1,
      purchase_price: bi.purchase_price || 0,
      selling_price: bi.product?.selling_price || Math.round((bi.purchase_price || 0) * 1.25),
      line_total: bi.line_total || 0,
      selectedForPrint: true,
      printQty: bi.quantity || 1
    }));

    setCompletedSummary({
      purchase_bill_id: bill.id,
      invoice_number: bill.invoice_number,
      supplier_name: bill.supplier?.name || 'Supplier',
      location_name: activeLocationName,
      total_amount: bill.total_amount || 0,
      items: mapped
    });
    setPrintPermissionDecision('pending');
    setStep('completed');
  };

  const activeLocationName =
    locations.find((l) => l.id === selectedLocationId)?.name || 'Main Shop';

  const totalRecentValue = recentBills.reduce((s, b) => s + (Number(b.total_amount) || 0), 0);

  const selectedPrintStickersCount = completedSummary
    ? completedSummary.items
        .filter((it) => it.selectedForPrint)
        .reduce((s, it) => s + (it.printQty || 1), 0)
    : 0;

  const filteredLinkProducts =
    linkSearch.trim().length > 0
      ? catalogProducts
          .filter(
            (p) =>
              p.name?.toLowerCase().includes(linkSearch.toLowerCase()) ||
              p.code?.toLowerCase().includes(linkSearch.toLowerCase()) ||
              p.oem_number?.toLowerCase().includes(linkSearch.toLowerCase())
          )
          .slice(0, 8)
      : [];

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-5 pb-24 md:pb-8">
      {/* Top Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-white dark:bg-zinc-900 p-4 sm:p-5 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm">
        <div className="flex items-start sm:items-center gap-3">
          <button
            onClick={() => navigate('/')}
            className="p-2 rounded-xl border border-gray-200 dark:border-zinc-700 hover:bg-gray-50 dark:hover:bg-zinc-800 text-gray-600 dark:text-zinc-300 flex-shrink-0"
            title="Back to Dashboard"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl sm:text-2xl font-extrabold text-gray-900 dark:text-white flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-indigo-600" />
                AI Auto Bill Scanner
              </h1>
              <span className="text-[11px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 px-2.5 py-0.5 rounded-full">
                99% Accuracy + Cross-Check
              </span>
            </div>
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-0.5">
              Scan purchase bills, verify every part & quantity added, and approve barcode printing
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Branch Selector */}
          <div className="flex items-center gap-1.5 bg-gray-50 dark:bg-zinc-800 px-3 py-1.5 rounded-xl border border-gray-200 dark:border-zinc-700">
            <Building2 className="w-4 h-4 text-indigo-600" />
            <span className="text-xs font-semibold text-gray-500 dark:text-zinc-400">Branch:</span>
            <select
              value={selectedLocationId}
              onChange={(e) => setSelectedLocationId(Number(e.target.value))}
              disabled={step === 'completed'}
              className="bg-transparent text-xs font-bold text-gray-900 dark:text-white focus:outline-none"
            >
              {(locations.length > 0 ? locations : [{ id: 1, name: 'Main Shop' }]).map((loc) => (
                <option key={loc.id} value={loc.id} className="dark:bg-zinc-900">
                  {loc.name}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={() => setShowApiKeyDrawer(!showApiKeyDrawer)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors ${
              geminiApiKey || openAiApiKey
                ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-300'
                : 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/30 dark:border-amber-800 dark:text-amber-300'
            }`}
          >
            <Key className="w-3.5 h-3.5" />
            {geminiApiKey || openAiApiKey ? 'AI Vision Key Active (99%)' : 'Set AI Vision Key'}
          </button>

          {step !== 'upload' && (
            <button
              type="button"
              onClick={handleResetToUpload}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-600 text-white hover:bg-indigo-700"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              New Scan
            </button>
          )}
        </div>
      </div>

      {/* Collapsible AI Vision API Key Drawer */}
      {showApiKeyDrawer && (
        <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-indigo-200 dark:border-indigo-900/50 shadow-sm space-y-3">
          <div className="flex justify-between items-center">
            <label className="text-xs font-bold text-gray-800 dark:text-zinc-200">
              AI Vision Engines (2-Pass Self-Audit for 99%+ Photo & Multi-Page Bill Accuracy)
            </label>
            <button onClick={() => setShowApiKeyDrawer(false)} className="text-gray-400 hover:text-gray-600">
              <X className="w-4 h-4" />
            </button>
          </div>
          <p className="text-[11px] text-gray-500 dark:text-zinc-400">
            Digital Tally/Busy PDFs extract at 99% automatically without any key. For camera photos or handwritten bills, add a free Google Gemini key (or OpenAI key) once so 2-Pass AI Vision verifies every line item and serial number.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Google Gemini API Key (Recommended)</label>
              <input
                type="password"
                placeholder="AIzaSy..."
                value={geminiApiKey}
                onChange={(e) => setGeminiApiKey(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-zinc-700 rounded-xl text-xs dark:bg-zinc-800 dark:text-white"
              />
            </div>
            <div>
              <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">OpenAI Vision API Key (Optional Backup)</label>
              <input
                type="password"
                placeholder="sk-..."
                value={openAiApiKey}
                onChange={(e) => setOpenAiApiKey(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-zinc-700 rounded-xl text-xs dark:bg-zinc-800 dark:text-white"
              />
            </div>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleSaveApiKey}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl"
            >
              Save API Keys
            </button>
          </div>
        </div>
      )}

      {/* 4-Step Pipeline Indicator */}
      <div className="grid grid-cols-4 gap-2">
        {[
          { key: 'upload', num: 1, label: 'Upload Bill' },
          { key: 'scanning', num: 2, label: 'AI Scan & Match' },
          { key: 'verify', num: 3, label: 'Cross-Check Items' },
          { key: 'completed', num: 4, label: 'Audit & Print Barcodes' }
        ].map((s, idx) => {
          const stepOrder = ['upload', 'scanning', 'verify', 'completed'];
          const currentIdx = stepOrder.indexOf(step);
          const isDone = idx < currentIdx;
          const isActive = idx === currentIdx;
          return (
            <div
              key={s.key}
              className={`px-3 py-2 rounded-xl border text-center transition-all ${
                isActive
                  ? 'bg-indigo-600 border-indigo-600 text-white shadow-sm'
                  : isDone
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-300'
                  : 'bg-white border-gray-200 text-gray-400 dark:bg-zinc-900 dark:border-zinc-800'
              }`}
            >
              <div className="text-[10px] font-bold uppercase tracking-wider">
                {isDone ? '✓ Done' : `Step ${s.num}`}
              </div>
              <div className="text-xs font-bold truncate">{s.label}</div>
            </div>
          );
        })}
      </div>

      {/* Error Alert */}
      {error && (
        <div className="p-3.5 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 rounded-xl text-xs font-medium text-red-700 dark:text-red-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Honest AI Key Notice when no Vision API Key is connected yet */}
      {!geminiApiKey && !openAiApiKey && (step === 'upload' || (step === 'verify' && scanEngineUsed.includes('ocr'))) && (
        <div className="p-3.5 bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-800 rounded-xl text-xs text-amber-900 dark:text-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
            <div>
              <strong>AI Vision Key Not Connected Yet:</strong> Digital PDFs work cleanly, but camera photos of long 40+ item bills with pen ticks need a free{' '}
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noreferrer"
                className="underline font-bold"
              >
                Google Gemini API key
              </a>{' '}
              for 99% extraction instead of basic browser OCR.
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowApiKeyDrawer(true)}
            className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-bold whitespace-nowrap"
          >
            Paste Free Gemini Key &rarr;
          </button>
        </div>
      )}

      {/* ==================== STAGE 1: UPLOAD & HISTORY ==================== */}
      {step === 'upload' && (
        <div className="space-y-5">
          {/* KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">Bills Processed</div>
              <div className="text-2xl font-extrabold text-gray-900 dark:text-white mt-1">{recentBills.length}</div>
            </div>
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">Total Inward Value</div>
              <div className="text-2xl font-extrabold text-indigo-600 dark:text-indigo-400 mt-1">
                ₹{totalRecentValue.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">Catalog Parts Ready</div>
              <div className="text-2xl font-extrabold text-emerald-600 dark:text-emerald-400 mt-1">
                {catalogProducts.length.toLocaleString('en-IN')}
              </div>
            </div>
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">Target Shop</div>
              <div className="text-lg font-extrabold text-gray-900 dark:text-white mt-1 truncate">
                {activeLocationName}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            {/* Left 2 cols: Scanner Input Card */}
            <div className="lg:col-span-2 bg-white dark:bg-zinc-900 p-5 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm space-y-4">
              <div className="flex items-center justify-between border-b border-gray-100 dark:border-zinc-800 pb-3">
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setScanMode('file')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                      scanMode === 'file'
                        ? 'bg-indigo-600 text-white'
                        : 'bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300'
                    }`}
                  >
                    <Camera className="w-3.5 h-3.5 inline mr-1.5" />
                    Photo / PDF Bill
                  </button>
                  <button
                    type="button"
                    onClick={() => setScanMode('text')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                      scanMode === 'text'
                        ? 'bg-indigo-600 text-white'
                        : 'bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300'
                    }`}
                  >
                    <ClipboardPaste className="w-3.5 h-3.5 inline mr-1.5" />
                    Paste Bill Text / CSV
                  </button>
                </div>
              </div>

              {scanMode === 'file' ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept="image/*,application/pdf"
                    className="hidden"
                    onChange={handleFileChange}
                  />
                  <input
                    ref={cameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="hidden"
                    onChange={handleFileChange}
                  />

                  <div
                    onClick={() => fileInputRef.current?.click()}
                    className="border-2 border-dashed border-indigo-200 dark:border-indigo-900/60 rounded-2xl p-8 text-center hover:bg-indigo-50/40 dark:hover:bg-indigo-950/20 transition-all cursor-pointer flex flex-col items-center justify-center space-y-3"
                  >
                    <div className="w-16 h-16 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 flex items-center justify-center">
                      <Upload className="w-8 h-8" />
                    </div>
                    <div>
                      <h3 className="text-base font-bold text-gray-900 dark:text-white">
                        Upload or Snap Wholesaler Purchase Bill
                      </h3>
                      <p className="text-xs text-gray-500 dark:text-zinc-400 mt-1 max-w-md mx-auto">
                        Auto-reads OEM part numbers, quantities, purchase rates & GST. Shows full cross-check before barcode printing.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          cameraInputRef.current?.click();
                        }}
                        className="flex items-center px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-sm"
                      >
                        <Camera className="w-4 h-4 mr-1.5" />
                        Take Photo with Camera
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        className="flex items-center px-4 py-2.5 border border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-200 rounded-xl text-xs font-bold hover:bg-gray-50 dark:hover:bg-zinc-800"
                      >
                        <FileText className="w-4 h-4 mr-1.5" />
                        Browse Image / PDF
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div className="space-y-3">
                  <p className="text-xs text-gray-600 dark:text-zinc-400">
                    Paste supplier invoice lines (WhatsApp bill, CSV, or table text — format:{' '}
                    <code className="bg-gray-100 dark:bg-zinc-800 px-1.5 py-0.5 rounded">
                      PartCode, Item Description, Qty, Rate
                    </code>
                    ):
                  </p>
                  <textarea
                    rows={7}
                    value={pastedText}
                    onChange={(e) => setPastedText(e.target.value)}
                    placeholder={`NATIONAL AUTO SPARES\nINV-9021\n0 242 135 515, BOSCH SPARK PLUG SET, 10, 340\n58510-1J000, HYUNDAI BRAKE CYLINDER, 2, 1450`}
                    className="w-full p-3 border border-gray-300 dark:border-zinc-700 rounded-xl text-xs font-mono dark:bg-zinc-800 dark:text-white focus:ring-2 focus:ring-indigo-500"
                  />
                  <button
                    type="button"
                    disabled={!pastedText.trim()}
                    onClick={() => handleStartScan(null, false, pastedText)}
                    className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold disabled:opacity-50"
                  >
                    Scan & Match Pasted Bill Lines &rarr;
                  </button>
                </div>
              )}

              {/* Sample Bill Strip */}
              <div className="bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-800/40 rounded-xl p-3.5 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="text-xs">
                  <div className="font-bold text-amber-900 dark:text-amber-300">
                    Want to test the 99% Cross-Check & Barcode Permission flow?
                  </div>
                  <div className="text-amber-800 dark:text-amber-400">
                    Run a sample Bosch / Castrol / Hyundai OEM wholesaler bill right now.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleStartScan(null, true)}
                  className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-xl whitespace-nowrap"
                >
                  Test Sample Bill &rarr;
                </button>
              </div>
            </div>

            {/* Right Column: Accuracy Safeguards Checklist */}
            <div className="bg-white dark:bg-zinc-900 p-5 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm space-y-4">
              <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-emerald-600" />
                Zero-Mistake Safeguards
              </h3>
              <ul className="space-y-3 text-xs text-gray-600 dark:text-zinc-300">
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <strong className="text-gray-900 dark:text-white">4-Tier Part Number Match:</strong> Checks exact OEM code, SKU, barcode, normalized code & product name so existing stock never duplicates.
                  </div>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <strong className="text-gray-900 dark:text-white">1-Click Product Linking:</strong> Uncertain rows show closest matches so you can link or mark New Part before saving.
                  </div>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <strong className="text-gray-900 dark:text-white">Math Checksum Guard:</strong> Verifies <code>Qty × Rate</code> and total sum against the printed bill grand total.
                  </div>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                  <div>
                    <strong className="text-gray-900 dark:text-white">Permission Before Printing:</strong> After adding stock, shows exact before/after quantities added per part and asks permission before opening the barcode printer.
                  </div>
                </li>
              </ul>
            </div>
          </div>

          {/* Recent Scanned Bills History */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm overflow-hidden">
            <div className="px-5 py-3.5 border-b border-gray-200 dark:border-zinc-800 flex justify-between items-center">
              <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                Recent Inward Bills (Cross-Check or Reprint Barcodes Anytime)
              </h3>
              <span className="text-xs text-gray-500">{recentBills.length} bills</span>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200 dark:divide-zinc-800 text-xs">
                <thead className="bg-gray-50 dark:bg-zinc-800/60">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-bold text-gray-500 uppercase">Date</th>
                    <th className="px-4 py-2.5 text-left font-bold text-gray-500 uppercase">Invoice No</th>
                    <th className="px-4 py-2.5 text-left font-bold text-gray-500 uppercase">Supplier</th>
                    <th className="px-4 py-2.5 text-left font-bold text-gray-500 uppercase">Items</th>
                    <th className="px-4 py-2.5 text-left font-bold text-gray-500 uppercase">Amount</th>
                    <th className="px-4 py-2.5 text-right font-bold text-gray-500 uppercase">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                  {recentBills.slice(0, 10).map((bill) => (
                    <tr key={bill.id} className="hover:bg-gray-50 dark:hover:bg-zinc-800/40">
                      <td className="px-4 py-3 text-gray-500 whitespace-nowrap">
                        {new Date(bill.date).toLocaleDateString('en-IN')}
                      </td>
                      <td className="px-4 py-3 font-mono font-bold text-gray-900 dark:text-white">
                        {bill.invoice_number}
                      </td>
                      <td className="px-4 py-3 font-semibold text-gray-800 dark:text-zinc-200">
                        {bill.supplier?.name || '-'}
                      </td>
                      <td className="px-4 py-3 text-gray-600 dark:text-zinc-400">
                        {bill.items?.length || 0} parts ({bill.items?.reduce((s: number, i: any) => s + (i.quantity || 0), 0) || 0} pcs)
                      </td>
                      <td className="px-4 py-3 font-bold text-gray-900 dark:text-white">
                        ₹{(bill.total_amount || 0).toLocaleString('en-IN')}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => handleReprintFromHistory(bill)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 rounded-lg font-bold"
                        >
                          <Printer className="w-3.5 h-3.5" />
                          Inspect & Print Barcodes
                        </button>
                      </td>
                    </tr>
                  ))}
                  {recentBills.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-gray-400">
                        No inward bills recorded yet. Upload your first bill above!
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================== STAGE 2: SCANNING PROGRESS ==================== */}
      {step === 'scanning' && (
        <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-800 p-12 text-center flex flex-col items-center justify-center space-y-4 shadow-sm">
          <div className="relative">
            <div className="w-20 h-20 rounded-2xl bg-indigo-600 text-white flex items-center justify-center animate-pulse shadow-lg">
              <Sparkles className="w-10 h-10" />
            </div>
            <Loader2 className="w-8 h-8 text-indigo-400 animate-spin absolute -top-2 -right-2" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">{scanStatusText}</h3>
            {ocrProgress !== null && (
              <div className="w-64 bg-gray-200 dark:bg-zinc-800 rounded-full h-2 mt-3 mx-auto overflow-hidden">
                <div
                  className="bg-indigo-600 h-2 transition-all"
                  style={{ width: `${ocrProgress}%` }}
                />
              </div>
            )}
            <p className="text-xs text-gray-500 dark:text-zinc-400 mt-2 max-w-md mx-auto">
              Extracting OEM part codes, purchase rates, quantities, and cross-checking against {catalogProducts.length} products in {activeLocationName}.
            </p>
          </div>
        </div>
      )}

      {/* ==================== STAGE 3: PRE-COMMIT CROSS-CHECK ==================== */}
      {step === 'verify' && (
        <div className="space-y-4">
          {/* Top Metadata & Image Preview Toggle */}
          <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                  Pre-Add Cross-Check
                </span>
                {scanEngineUsed && (
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-gray-100 dark:bg-zinc-800 text-gray-600 dark:text-zinc-300">
                    Engine: {scanEngineUsed}
                  </span>
                )}
              </div>
              {previewUrl && (
                <button
                  type="button"
                  onClick={() => setShowImagePreview(!showImagePreview)}
                  className="text-xs font-bold text-indigo-600 hover:underline flex items-center gap-1"
                >
                  <Eye className="w-3.5 h-3.5" />
                  {showImagePreview ? 'Hide Original Bill Photo' : 'Show Original Bill Photo'}
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Supplier Name</label>
                <input
                  type="text"
                  value={supplierName}
                  onChange={(e) => setSupplierName(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg text-xs font-bold dark:bg-zinc-800 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Invoice Number</label>
                <input
                  type="text"
                  value={invoiceNumber}
                  onChange={(e) => setInvoiceNumber(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg text-xs font-bold font-mono dark:bg-zinc-800 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Invoice Date</label>
                <input
                  type="date"
                  value={invoiceDate}
                  onChange={(e) => setInvoiceDate(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg text-xs font-semibold dark:bg-zinc-800 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Printed Bill Total</label>
                <input
                  type="number"
                  value={grandTotal}
                  onChange={(e) => setGrandTotal(parseFloat(e.target.value) || 0)}
                  className="w-full px-2.5 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg text-xs font-bold dark:bg-zinc-800 dark:text-white"
                />
              </div>
              <div>
                <label className="block text-[10px] font-bold uppercase text-gray-500 mb-1">Extracted Items Sum</label>
                <div className="px-2.5 py-1.5 bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800 rounded-lg text-xs font-extrabold text-indigo-700 dark:text-indigo-300">
                  ₹{computedTotal.toLocaleString('en-IN')} ({totalAddedPieces} pcs)
                </div>
              </div>
            </div>

            {/* Checksum Banner */}
            <div
              className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs font-semibold ${
                isMathVerified && Math.abs(computedTotal - grandTotal) <= Math.max(5, grandTotal * 0.02)
                  ? 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-800/40 text-emerald-800 dark:text-emerald-300'
                  : 'bg-amber-50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800/40 text-amber-800 dark:text-amber-300'
              }`}
            >
              <div className="flex items-center gap-2">
                {Math.abs(computedTotal - grandTotal) <= Math.max(5, grandTotal * 0.02) ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0" />
                )}
                <span>
                  {Math.abs(computedTotal - grandTotal) <= Math.max(5, grandTotal * 0.02)
                    ? `Math Verified: Extracted items sum (₹${computedTotal.toLocaleString('en-IN')}) matches invoice total.`
                    : `Difference of ₹${Math.abs(computedTotal - grandTotal).toLocaleString('en-IN')} between extracted sum (₹${computedTotal.toLocaleString('en-IN')}) and bill total (₹${grandTotal.toLocaleString('en-IN')}) — please inspect rates/GST below.`}
                </span>
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                {auditReport && (
                  <span className="bg-white dark:bg-zinc-800 px-2 py-0.5 rounded font-bold text-indigo-600 dark:text-indigo-300">
                    {auditReport.passes_run}-Pass Audit • {auditReport.avg_confidence}% Avg Confidence
                  </span>
                )}
                <span className="bg-white dark:bg-zinc-800 px-2 py-0.5 rounded font-bold">
                  {existingCount} Existing Matched • {newCount} New Parts
                </span>
              </div>
            </div>

            {/* Missing Serial Number Alert */}
            {auditReport && (auditReport.serial_gaps.length > 0 || auditReport.missing_count > 0) && (
              <div className="p-3 rounded-xl border border-red-300 bg-red-50 dark:bg-red-950/30 dark:border-red-800 text-xs font-bold text-red-800 dark:text-red-300 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 flex-shrink-0 text-red-600" />
                <span>
                  Row Completeness Warning:{' '}
                  {auditReport.serial_gaps.length > 0
                    ? `Serial number(s) #${auditReport.serial_gaps.join(', #')} appear missing between extracted lines.`
                    : `${auditReport.missing_count} printed row(s) may be missing.`}{' '}
                  Compare with the bill photo and click &quot;Add Missing Item&quot; if needed.
                </span>
              </div>
            )}
          </div>

          {/* Main Split View: Optional Bill Photo + Extracted Items */}
          <div className={`grid gap-4 ${previewUrl && showImagePreview ? 'grid-cols-1 lg:grid-cols-12' : 'grid-cols-1'}`}>
            {previewUrl && showImagePreview && (
              <div className="lg:col-span-4 bg-white dark:bg-zinc-900 p-3 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm h-fit lg:sticky lg:top-4">
                <div className="text-[11px] font-bold uppercase text-gray-500 mb-2">
                  Original Uploaded Bill Photo {previewPageCount > 1 ? `(${previewPageCount} Pages)` : ''}
                </div>
                <img
                  src={previewUrl}
                  alt="Uploaded bill preview"
                  className="w-full max-h-[65vh] object-contain rounded-xl border border-gray-100 dark:border-zinc-800 bg-gray-50"
                />
              </div>
            )}

            <div className={`${previewUrl && showImagePreview ? 'lg:col-span-8' : ''} space-y-3`}>
              <div className="flex justify-between items-center">
                <h3 className="text-xs font-bold uppercase tracking-wider text-gray-700 dark:text-zinc-300">
                  Review Parts & Stock Impact ({includedItems.length} of {items.length} selected)
                </h3>
                <button
                  type="button"
                  onClick={handleAddEmptyRow}
                  className="flex items-center gap-1 px-3 py-1.5 bg-white dark:bg-zinc-900 border border-gray-300 dark:border-zinc-700 rounded-xl text-xs font-bold text-gray-700 dark:text-zinc-200 hover:bg-gray-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Missing Item
                </button>
              </div>

              <div className="space-y-2.5">
                {items.map((item, idx) => (
                  <div
                    key={item.temp_id || idx}
                    className={`p-3.5 rounded-2xl border transition-all ${
                      item.included
                        ? 'bg-white dark:bg-zinc-900 border-gray-200 dark:border-zinc-800 shadow-xs'
                        : 'bg-gray-50 dark:bg-zinc-900/40 border-gray-200 dark:border-zinc-800 opacity-60'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2 pb-2 border-b border-gray-100 dark:border-zinc-800">
                      <div className="flex items-start gap-2.5 flex-1">
                        <input
                          type="checkbox"
                          checked={item.included}
                          onChange={(e) => handleItemChange(idx, 'included', e.target.checked)}
                          className="mt-1 w-4 h-4 rounded text-indigo-600 border-gray-300"
                        />
                        <div className="flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-mono font-bold bg-gray-100 dark:bg-zinc-800 text-gray-700 dark:text-zinc-300">
                              #{item.sr_no || idx + 1}
                            </span>
                            {!item.is_new ? (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 uppercase">
                                ✓ Existing Part ({item.match_reason || 'Matched'})
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 uppercase">
                                + New Part (Will Create)
                              </span>
                            )}
                            {item.match_confidence !== undefined && (
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                                  item.match_confidence >= 95
                                    ? 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300'
                                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300'
                                }`}
                              >
                                {item.match_confidence}% Confidence
                              </span>
                            )}
                            {!item.math_ok && (
                              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-red-100 text-red-700">
                                Check Qty × Rate
                              </span>
                            )}
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <input
                              type="text"
                              value={item.part_number}
                              onChange={(e) => handleItemChange(idx, 'part_number', e.target.value)}
                              placeholder="Part Code"
                              className="px-2.5 py-1 border border-gray-200 dark:border-zinc-700 rounded-lg text-xs font-mono font-bold text-indigo-600 dark:text-indigo-400 dark:bg-zinc-800"
                            />
                            <input
                              type="text"
                              value={item.description}
                              onChange={(e) => handleItemChange(idx, 'description', e.target.value)}
                              placeholder="Item Description"
                              className="sm:col-span-2 px-2.5 py-1 border border-gray-200 dark:border-zinc-700 rounded-lg text-xs font-bold uppercase text-gray-900 dark:text-white dark:bg-zinc-800"
                            />
                          </div>

                          {/* Matched Product Info + Link Switcher */}
                          <div className="flex flex-wrap items-center gap-2 text-[11px]">
                            {!item.is_new && item.matched_product_name && (
                              <span className="text-gray-600 dark:text-zinc-400">
                                Adding to catalog item: <strong className="text-gray-900 dark:text-white">{item.matched_product_name}</strong>
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setLinkingIndex(linkingIndex === idx ? null : idx);
                                setLinkSearch('');
                              }}
                              className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-400 font-bold hover:underline"
                            >
                              <Link2 className="w-3 h-3" />
                              {item.is_new ? 'Link to Existing Item' : 'Change Linked Item'}
                            </button>
                            {!item.is_new && (
                              <button
                                type="button"
                                onClick={() => handleUnlinkToNew(idx)}
                                className="inline-flex items-center gap-1 text-gray-500 hover:text-red-600 font-semibold"
                              >
                                <Unlink className="w-3 h-3" />
                                Create as New Instead
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleDeleteItem(idx)}
                        className="p-1.5 text-gray-400 hover:text-red-600 self-end sm:self-start"
                        title="Remove line item"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Product Link Search Popover */}
                    {linkingIndex === idx && (
                      <div className="my-2 p-3 bg-indigo-50/60 dark:bg-zinc-800 rounded-xl border border-indigo-200 dark:border-zinc-700 space-y-2">
                        <div className="flex items-center gap-2">
                          <Search className="w-4 h-4 text-gray-400" />
                          <input
                            type="text"
                            autoFocus
                            value={linkSearch}
                            onChange={(e) => setLinkSearch(e.target.value)}
                            placeholder="Search your existing products by name or part number..."
                            className="flex-1 px-2.5 py-1.5 bg-white dark:bg-zinc-900 border border-gray-300 dark:border-zinc-700 rounded-lg text-xs dark:text-white"
                          />
                          <button
                            type="button"
                            onClick={() => setLinkingIndex(null)}
                            className="text-xs text-gray-500 font-semibold"
                          >
                            Close
                          </button>
                        </div>

                        {item.suggested_matches && item.suggested_matches.length > 0 && !linkSearch && (
                          <div className="space-y-1">
                            <div className="text-[10px] font-bold uppercase text-gray-500">Suggested Catalog Matches:</div>
                            {item.suggested_matches.map((cand) => (
                              <button
                                key={cand.id}
                                type="button"
                                onClick={() => {
                                  const full = catalogProducts.find((p) => p.id === cand.id) || cand;
                                  handleLinkExistingProduct(idx, full);
                                }}
                                className="w-full text-left px-2.5 py-1.5 bg-white dark:bg-zinc-900 hover:bg-indigo-50 dark:hover:bg-zinc-700 rounded-lg border border-gray-200 dark:border-zinc-700 flex justify-between items-center text-xs"
                              >
                                <span>
                                  <strong>{cand.name}</strong> <span className="font-mono text-indigo-600">({cand.code})</span>
                                </span>
                                <span className="text-[11px] font-bold text-emerald-600">
                                  {cand.similarity}% match • Stock: {cand.current_stock}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}

                        {filteredLinkProducts.length > 0 && (
                          <div className="max-h-40 overflow-y-auto space-y-1">
                            {filteredLinkProducts.map((prod) => (
                              <button
                                key={prod.id}
                                type="button"
                                onClick={() => handleLinkExistingProduct(idx, prod)}
                                className="w-full text-left px-2.5 py-1.5 bg-white dark:bg-zinc-900 hover:bg-indigo-50 dark:hover:bg-zinc-700 rounded-lg border border-gray-200 dark:border-zinc-700 flex justify-between items-center text-xs"
                              >
                                <span>
                                  <strong>{prod.name}</strong> <span className="font-mono text-indigo-600">({prod.code})</span>
                                </span>
                                <span className="text-[11px] text-gray-500">₹{prod.selling_price}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Numeric Controls */}
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 pt-2 text-xs">
                      <div>
                        <label className="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">
                          Adding Qty
                        </label>
                        <input
                          type="number"
                          min="1"
                          value={item.quantity}
                          onChange={(e) => handleItemChange(idx, 'quantity', parseInt(e.target.value) || 1)}
                          className="w-full px-2 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg font-extrabold text-center dark:bg-zinc-800 dark:text-white"
                        />
                        <div className="text-[10px] text-center mt-0.5 text-gray-500">
                          {item.current_stock} &rarr;{' '}
                          <strong className="text-emerald-600">{item.current_stock + (item.quantity || 0)} pcs</strong>
                        </div>
                      </div>

                      <div>
                        <label className="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">
                          Purchase Rate (₹)
                        </label>
                        <input
                          type="number"
                          value={item.purchase_rate}
                          onChange={(e) => handleItemChange(idx, 'purchase_rate', parseFloat(e.target.value) || 0)}
                          className="w-full px-2 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg font-bold text-center dark:bg-zinc-800 dark:text-white"
                        />
                        <div className="text-[10px] text-center mt-0.5 text-gray-500">
                          Line: ₹{((item.quantity || 1) * (item.purchase_rate || 0)).toLocaleString('en-IN')}
                        </div>
                      </div>

                      <div>
                        <label className="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">
                          Selling Price (₹)
                        </label>
                        <input
                          type="number"
                          value={item.selling_price}
                          onChange={(e) => handleItemChange(idx, 'selling_price', parseFloat(e.target.value) || 0)}
                          className="w-full px-2 py-1.5 border border-indigo-300 dark:border-indigo-700 rounded-lg font-bold text-center text-indigo-700 dark:text-indigo-300 dark:bg-zinc-800"
                        />
                        <div className="text-[10px] text-center mt-0.5 text-indigo-500">
                          Margin: ₹{Math.max(0, (item.selling_price || 0) - (item.purchase_rate || 0))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-[10px] font-bold text-gray-500 uppercase mb-0.5">HSN Code</label>
                        <input
                          type="text"
                          value={item.hsn_code || '8708'}
                          onChange={(e) => handleItemChange(idx, 'hsn_code', e.target.value)}
                          className="w-full px-2 py-1.5 border border-gray-300 dark:border-zinc-700 rounded-lg font-mono text-center dark:bg-zinc-800 dark:text-white"
                        />
                      </div>

                      <div className="flex flex-col justify-center items-center bg-gray-50 dark:bg-zinc-800/70 rounded-lg p-1.5">
                        <span className="text-[10px] text-gray-500 uppercase font-bold">Target Stock</span>
                        <span className="text-sm font-extrabold text-emerald-600">
                          {item.current_stock + (item.quantity || 0)} pcs
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Sticky Footer Actions */}
          <div className="bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-md flex flex-col sm:flex-row justify-between items-center gap-3 sticky bottom-2 z-20">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleResetToUpload}
                className="px-4 py-2 border border-gray-300 dark:border-zinc-700 rounded-xl text-xs font-bold text-gray-700 dark:text-zinc-200 hover:bg-gray-50"
              >
                &larr; Rescan Another Bill
              </button>
              <div className="text-xs text-gray-600 dark:text-zinc-400">
                Ready to add <strong className="text-gray-900 dark:text-white">{includedItems.length} parts</strong> (+
                <strong>{totalAddedPieces} pcs</strong>) to <strong>{activeLocationName}</strong>
              </div>
            </div>

            <button
              type="button"
              disabled={isSubmitting || includedItems.length === 0}
              onClick={handleCommitStock}
              className="w-full sm:w-auto px-6 py-3 bg-gradient-to-r from-indigo-600 to-violet-600 hover:from-indigo-700 hover:to-violet-700 text-white rounded-xl text-sm font-extrabold shadow-md flex items-center justify-center gap-2 disabled:opacity-50"
            >
              {isSubmitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Adding Stock to Inventory...
                </>
              ) : (
                <>
                  <PackageCheck className="w-4 h-4" />
                  Complete & Add Stock (Cross-Check Next)
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* ==================== STAGE 4: COMPLETED AUDIT & BARCODE PERMISSION ==================== */}
      {step === 'completed' && completedSummary && (
        <div className="space-y-5">
          {/* Success Audit Header */}
          <div className="bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/50 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="w-11 h-11 rounded-xl bg-emerald-600 text-white flex items-center justify-center flex-shrink-0">
                <PackageCheck className="w-6 h-6" />
              </div>
              <div>
                <h2 className="text-lg font-extrabold text-emerald-950 dark:text-emerald-200">
                  Stock Added! Cross-Check Every Part & Quantity Before Printing Barcodes
                </h2>
                <p className="text-xs text-emerald-800 dark:text-emerald-300 mt-0.5">
                  Invoice <strong>{completedSummary.invoice_number}</strong> • Supplier:{' '}
                  <strong>{completedSummary.supplier_name}</strong> • Branch:{' '}
                  <strong>{completedSummary.location_name}</strong>
                </p>
              </div>
            </div>
            <div className="bg-white dark:bg-zinc-900 px-4 py-2.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-right">
              <div className="text-[10px] font-bold uppercase text-gray-500">Total Added Value</div>
              <div className="text-lg font-extrabold text-emerald-700 dark:text-emerald-400">
                ₹{completedSummary.total_amount.toLocaleString('en-IN')}
              </div>
            </div>
          </div>

          {/* Audit Summary Pills */}
          <div className="grid grid-cols-3 gap-3">
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">Existing Stock Updated</div>
              <div className="text-xl font-extrabold text-emerald-600 mt-1">
                {completedSummary.items.filter((i) => !i.is_new).length} parts
              </div>
            </div>
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">New Parts Created</div>
              <div className="text-xl font-extrabold text-blue-600 mt-1">
                {completedSummary.items.filter((i) => i.is_new).length} parts
              </div>
            </div>
            <div className="bg-white dark:bg-zinc-900 p-4 rounded-xl border border-gray-200 dark:border-zinc-800">
              <div className="text-[11px] font-bold text-gray-500 uppercase">Total Qty Added</div>
              <div className="text-xl font-extrabold text-indigo-600 mt-1">
                +{completedSummary.items.reduce((s, i) => s + (i.quantity || 0), 0)} pcs
              </div>
            </div>
          </div>

          {/* Detailed Cross-Check Table */}
          <div className="bg-white dark:bg-zinc-900 rounded-2xl border border-gray-200 dark:border-zinc-800 shadow-sm overflow-hidden">
            <div className="px-5 py-3.5 border-b border-gray-200 dark:border-zinc-800 flex justify-between items-center">
              <h3 className="text-sm font-bold text-gray-900 dark:text-white">
                Cross-Check Report: Exact Parts & Quantities Added
              </h3>
              <span className="text-xs text-gray-500">Uncheck any item if you don&apos;t want stickers printed for it</span>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-gray-200 dark:divide-zinc-800 text-xs">
                <thead className="bg-gray-50 dark:bg-zinc-800/60">
                  <tr>
                    <th className="px-4 py-3 text-left font-bold text-gray-500 uppercase">Print</th>
                    <th className="px-4 py-3 text-left font-bold text-gray-500 uppercase">Part Code</th>
                    <th className="px-4 py-3 text-left font-bold text-gray-500 uppercase">Part Added</th>
                    <th className="px-4 py-3 text-left font-bold text-gray-500 uppercase">Status</th>
                    <th className="px-4 py-3 text-center font-bold text-gray-500 uppercase">Old Qty</th>
                    <th className="px-4 py-3 text-center font-bold text-gray-500 uppercase">Added Qty</th>
                    <th className="px-4 py-3 text-center font-bold text-gray-500 uppercase">Final Stock</th>
                    <th className="px-4 py-3 text-right font-bold text-gray-500 uppercase">Selling Price</th>
                    <th className="px-4 py-3 text-center font-bold text-gray-500 uppercase">Stickers</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-zinc-800">
                  {completedSummary.items.map((item, idx) => (
                    <tr key={`${item.id}-${idx}`} className="hover:bg-gray-50 dark:hover:bg-zinc-800/40">
                      <td className="px-4 py-3">
                        <input
                          type="checkbox"
                          checked={item.selectedForPrint}
                          onChange={() => handleToggleCompletedPrintItem(idx)}
                          className="w-4 h-4 rounded text-indigo-600 border-gray-300"
                        />
                      </td>
                      <td className="px-4 py-3 font-mono font-bold text-indigo-600 dark:text-indigo-400">
                        {item.code}
                      </td>
                      <td className="px-4 py-3 font-bold text-gray-900 dark:text-white uppercase">
                        {item.name}
                      </td>
                      <td className="px-4 py-3">
                        {item.is_new ? (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300 uppercase">
                            New Part Created
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300 uppercase">
                            Existing Updated
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center text-gray-500">{item.previous_stock} pcs</td>
                      <td className="px-4 py-3 text-center font-extrabold text-emerald-600">
                        +{item.quantity} pcs
                      </td>
                      <td className="px-4 py-3 text-center font-extrabold text-gray-900 dark:text-white">
                        {item.new_stock} pcs
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-gray-900 dark:text-white">
                        ₹{(item.selling_price || 0).toLocaleString('en-IN')}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <input
                          type="number"
                          min="1"
                          disabled={!item.selectedForPrint}
                          value={item.printQty}
                          onChange={(e) => handleCompletedPrintQtyChange(idx, parseInt(e.target.value) || 1)}
                          className="w-16 px-2 py-1 border border-gray-300 dark:border-zinc-700 rounded-lg text-center font-bold dark:bg-zinc-800 dark:text-white disabled:opacity-40"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Explicit Permission Box Before Printing Barcodes */}
          <div className="bg-indigo-50 dark:bg-indigo-950/30 border-2 border-indigo-200 dark:border-indigo-800 rounded-2xl p-5 flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4 shadow-sm">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-indigo-900 dark:text-indigo-200 font-extrabold text-base">
                <Printer className="w-5 h-5 text-indigo-600" />
                Permission Required: Print Barcodes Now?
              </div>
              <p className="text-xs text-indigo-800 dark:text-indigo-300">
                {printPermissionDecision === 'approved'
                  ? `Approved — ${selectedPrintStickersCount} barcode labels queued for printing.`
                  : printPermissionDecision === 'skipped'
                  ? 'Barcode printing skipped. Stock update is safely saved.'
                  : `You have cross-checked ${completedSummary.items.length} added parts. Do you give permission to print ${selectedPrintStickersCount} barcode stickers now?`}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 w-full lg:w-auto">
              <button
                type="button"
                onClick={handleApproveAndPrintBarcodes}
                disabled={selectedPrintStickersCount === 0}
                className="flex-1 lg:flex-none px-5 py-3 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold shadow-md flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <Check className="w-4 h-4" />
                Yes, Permit & Print ({selectedPrintStickersCount} Barcodes)
              </button>
              <button
                type="button"
                onClick={() => setPrintPermissionDecision('skipped')}
                className="flex-1 lg:flex-none px-4 py-3 bg-white dark:bg-zinc-900 border border-gray-300 dark:border-zinc-700 text-gray-700 dark:text-zinc-200 hover:bg-gray-50 rounded-xl text-xs font-bold"
              >
                No, Skip Printing
              </button>
              <button
                type="button"
                onClick={handleResetToUpload}
                className="px-4 py-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold"
              >
                Scan Next Bill
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Barcode Printer Modal (Only opens after user permission) */}
      {isBatchBarcodeOpen && (
        <BatchBarcodeModal
          isOpen={isBatchBarcodeOpen}
          onClose={() => setIsBatchBarcodeOpen(false)}
          items={barcodeItemsToPrint}
        />
      )}
    </div>
  );
}
