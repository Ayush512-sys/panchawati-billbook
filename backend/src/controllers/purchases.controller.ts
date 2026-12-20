import { Request, Response } from 'express';
import { prisma, io } from '../index';

interface ParsedBillItem {
  part_number?: string;
  description: string;
  brand?: string;
  hsn_code?: string;
  quantity: number;
  unit_rate: number;
  discount_percent?: number;
  gst_percent?: number;
  mrp?: number | null;
  line_total?: number;
  ai_confidence?: number;
}

interface ParsedBillData {
  supplier_name: string;
  supplier_gst?: string;
  invoice_number: string;
  invoice_date?: string;
  subtotal?: number;
  tax_amount?: number;
  grand_total: number;
  items: ParsedBillItem[];
}

const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash-latest'];

const normalizeCode = (value?: string | null): string =>
  (value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

const tokenize = (value?: string | null): string[] =>
  (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);

const tokenSimilarity = (a: string, b: string): number => {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let overlap = 0;
  for (const w of setA) {
    if (setB.has(w)) overlap++;
  }
  const union = new Set([...ta, ...tb]).size;
  return union > 0 ? overlap / union : 0;
};

async function extractWithGemini(
  apiKey: string,
  fileBuffer: Buffer,
  mimeType: string
): Promise<{ parsed: ParsedBillData; modelUsed: string }> {
  const base64Image = fileBuffer.toString('base64');
  const prompt = `You are a 99.9% accuracy OCR and automobile spare parts wholesale GST invoice extraction engine.
Carefully inspect EVERY line of this supplier purchase bill / tax invoice image or PDF.

CRITICAL ACCURACY RULES:
1. Extract EVERY item row on the bill — never skip rows and never invent items not printed on the bill.
2. Preserve exact OEM / Manufacturer Part Numbers (e.g. "0 242 135 515", "58510-1J000", "MND-102"). Look closely at 0 vs O, 1 vs 7 vs I, 5 vs S, 8 vs B. If no part code column exists, return "".
3. Extract billed quantity accurately (integer or numeric, do not confuse HSN or pack size with quantity).
4. Extract net purchase unit_rate (rate per piece before GST, after trade discount if applied) and exact line_total printed on the invoice row.
5. Verify math internally: check whether quantity * unit_rate matches line_total and whether item totals reconcile with subtotal/grand_total.
6. Provide ai_confidence (integer 0 to 100) for each item based on visual clarity and math consistency.

Return ONLY valid JSON (no markdown fences) matching this schema:
{
  "supplier_name": "string",
  "supplier_gst": "string or null",
  "invoice_number": "string",
  "invoice_date": "YYYY-MM-DD or null",
  "subtotal": number,
  "tax_amount": number,
  "grand_total": number,
  "items": [
    {
      "part_number": "string",
      "description": "string",
      "brand": "string or null",
      "hsn_code": "string or null",
      "quantity": number,
      "unit_rate": number,
      "discount_percent": number,
      "gst_percent": number,
      "mrp": number or null,
      "line_total": number,
      "ai_confidence": number
    }
  ]
}`;

  let lastError = 'Gemini Vision request failed';

  for (const model of GEMINI_MODELS) {
    try {
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const aiResponse = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mimeType, data: base64Image } }
              ]
            }
          ],
          generationConfig: {
            response_mime_type: 'application/json',
            temperature: 0.05
          }
        })
      });

      if (!aiResponse.ok) {
        const errText = await aiResponse.text();
        lastError = `${model}: ${errText}`;
        if (aiResponse.status === 400 || aiResponse.status === 401 || aiResponse.status === 403) {
          throw new Error(`Invalid or unauthorized Gemini API key (${aiResponse.status})`);
        }
        continue;
      }

      const aiJson: any = await aiResponse.json();
      const rawText = aiJson.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawText) {
        lastError = `${model}: Empty response`;
        continue;
      }

      const cleaned = rawText
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```$/i, '')
        .trim();

      const parsed = JSON.parse(cleaned);
      if (!parsed || !Array.isArray(parsed.items)) {
        lastError = `${model}: Missing items array in AI response`;
        continue;
      }

      return { parsed, modelUsed: model };
    } catch (err: any) {
      lastError = err.message || lastError;
      if (lastError.includes('Invalid or unauthorized Gemini API key')) {
        throw err;
      }
    }
  }

  throw new Error(lastError);
}

function parseInvoiceFromRawText(rawText: string): ParsedBillData {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let supplierName = 'Wholesale Auto Supplier';
  let invoiceNumber = `INV-${Date.now().toString().slice(-6)}`;
  let invoiceDate = new Date().toISOString().split('T')[0];
  let supplierGst = '';
  let grandTotal = 0;

  for (const line of lines.slice(0, 10)) {
    const gstMatch = line.match(/\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1})\b/i);
    if (gstMatch) supplierGst = gstMatch[1].toUpperCase();

    const invMatch = line.match(/(?:inv(?:oice)?|bill)\s*(?:no|num|#|:|\.)*\s*[:#\-]?\s*([A-Z0-9\-\/]{3,24})/i);
    if (invMatch && !/date|total|amount|tax/i.test(invMatch[1])) {
      invoiceNumber = invMatch[1].toUpperCase();
    }

    const dateMatch = line.match(/\b(\d{4}[-\/]\d{2}[-\/]\d{2}|\d{2}[-\/]\d{2}[-\/]\d{4})\b/);
    if (dateMatch) {
      const d = dateMatch[1];
      if (/^\d{2}[-\/]\d{2}[-\/]\d{4}$/.test(d)) {
        const [dd, mm, yyyy] = d.split(/[-\/]/);
        invoiceDate = `${yyyy}-${mm}-${dd}`;
      } else {
        invoiceDate = d.replace(/\//g, '-');
      }
    }

    if (
      supplierName === 'Wholesale Auto Supplier' &&
      line.length >= 4 &&
      !/invoice|tax|bill|gstin|date|page|qty|rate|amount|sl\s*no/i.test(line)
    ) {
      supplierName = line.replace(/[^a-zA-Z0-9\s&\.\-]/g, '').trim().slice(0, 60) || supplierName;
    }
  }

  for (const line of lines) {
    const totMatch = line.match(/(?:grand\s*total|net\s*amount|bill\s*amount|invoice\s*total)\s*[:=\-]?\s*(?:rs\.?|₹)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (totMatch) {
      grandTotal = parseFloat(totMatch[1].replace(/,/g, '')) || grandTotal;
    }
  }

  const parsedItems: ParsedBillItem[] = [];
  const skipRegex = /^(sr|sl|s\.no|item|part|description|particulars|hsn|gst|subtotal|cgst|sgst|igst|grand\s*total|total|round\s*off|thank|terms|authorized)/i;

  for (const line of lines) {
    if (skipRegex.test(line)) continue;

    // CSV / TSV / Pipe format: part_number, description, qty, rate [, total]
    const delimited = line.split(/\s*[,\t|]\s*/);
    if (delimited.length >= 3) {
      const nums = delimited.map((c) => Number(c.replace(/[₹,]/g, '').trim()));
      const lastIdx = delimited.length - 1;
      if (!isNaN(nums[lastIdx]) && !isNaN(nums[lastIdx - 1])) {
        if (delimited.length >= 4 && !isNaN(nums[lastIdx - 2]) && nums[lastIdx - 2] > 0) {
          // Format with qty, rate, total OR desc, qty, rate
          const qty = nums[lastIdx - 2];
          const rate = nums[lastIdx - 1];
          const tot = nums[lastIdx];
          const looksLikeLineTotal = Math.abs(qty * rate - tot) <= Math.max(5, tot * 0.25);
          if (looksLikeLineTotal) {
            const partNo = delimited.length >= 5 ? delimited[0].trim() : '';
            const desc = (delimited.length >= 5 ? delimited.slice(1, lastIdx - 2) : delimited.slice(0, lastIdx - 2)).join(' ').trim();
            if (desc) {
              parsedItems.push({
                part_number: partNo,
                description: desc.toUpperCase(),
                quantity: Math.max(1, Math.round(qty)),
                unit_rate: rate,
                line_total: tot,
                ai_confidence: 95
              });
              continue;
            }
          }
        }
        // Fallback 3-col: [part,] desc, qty, rate
        const qty = nums[lastIdx - 1];
        const rate = nums[lastIdx];
        if (qty > 0 && rate > 0) {
          const partNo = delimited.length >= 4 ? delimited[0].trim() : '';
          const desc = (delimited.length >= 4 ? delimited.slice(1, lastIdx - 1) : delimited.slice(0, lastIdx - 1)).join(' ').trim();
          if (desc) {
            parsedItems.push({
              part_number: partNo,
              description: desc.toUpperCase(),
              quantity: Math.max(1, Math.round(qty)),
              unit_rate: rate,
              line_total: qty * rate,
              ai_confidence: 93
            });
            continue;
          }
        }
      }
    }

    // OCR / Free-text row ending with numbers: [optional sl] [optional part code] <description> <qty> [pcs] <rate> [<total>]
    const rowMatch = line.match(
      /^(?:\d{1,3}[\.\)]\s+)?([A-Z0-9][A-Z0-9\-]{3,20}\s+)?(.+?)\s+(\d+(?:\.\d+)?)\s*(?:pcs|nos|pc|set|ltr|pkt|box)?\s+(?:rs\.?|₹)?(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?:\s+(?:rs\.?|₹)?(\d+(?:,\d{3})*(?:\.\d{1,2})?))?$/i
    );
    if (rowMatch) {
      const partCandidate = (rowMatch[1] || '').trim();
      const desc = (rowMatch[2] || '').trim();
      const qty = parseFloat(rowMatch[3]);
      const n1 = parseFloat(rowMatch[4].replace(/,/g, ''));
      const n2 = rowMatch[5] ? parseFloat(rowMatch[5].replace(/,/g, '')) : null;

      if (desc.length >= 3 && qty > 0 && qty < 5000 && n1 > 0) {
        const unitRate = n1;
        const lineTotal = n2 && n2 >= unitRate * qty * 0.6 ? n2 : qty * unitRate;
        parsedItems.push({
          part_number: /\d/.test(partCandidate) ? partCandidate.toUpperCase() : '',
          description: desc.toUpperCase(),
          quantity: Math.max(1, Math.round(qty)),
          unit_rate: unitRate,
          line_total: lineTotal,
          ai_confidence: 86
        });
      }
    }
  }

  const itemsSum = parsedItems.reduce((acc, it) => acc + (it.line_total || it.quantity * it.unit_rate), 0);

  return {
    supplier_name: supplierName,
    supplier_gst: supplierGst,
    invoice_number: invoiceNumber,
    invoice_date: invoiceDate,
    subtotal: itemsSum,
    tax_amount: 0,
    grand_total: grandTotal || itemsSum,
    items: parsedItems
  };
}

export const scanPurchaseBill = async (req: Request, res: Response) => {
  try {
    let fileBuffer: Buffer | null = null;
    let mimeType = 'image/jpeg';

    if (req.file) {
      fileBuffer = req.file.buffer;
      mimeType = req.file.mimetype;
    } else if (req.body.imageBase64) {
      const base64Data = req.body.imageBase64.replace(/^data:[^;]+;base64,/, '');
      fileBuffer = Buffer.from(base64Data, 'base64');
      mimeType = req.body.mimeType || 'image/jpeg';
    }

    const rawText = typeof req.body.rawText === 'string' ? req.body.rawText.trim() : '';
    const apiKey = ((req.headers['x-gemini-api-key'] as string) || process.env.GEMINI_API_KEY || '').trim();
    const isDemo = req.body.isDemo === true || req.body.isDemo === 'true';
    const requestedLocationId = req.body.location_id ? Number(req.body.location_id) : null;

    let parsedData: ParsedBillData;
    let scanEngine = 'demo';

    if (isDemo) {
      parsedData = getSampleAutoPartsInvoice();
      scanEngine = 'sample-demo';
    } else if (fileBuffer && apiKey) {
      const { parsed, modelUsed } = await extractWithGemini(apiKey, fileBuffer, mimeType);
      parsedData = parsed;
      scanEngine = `gemini-vision (${modelUsed})`;
    } else if (rawText) {
      parsedData = parseInvoiceFromRawText(rawText);
      if (parsedData.items.length === 0) {
        return res.status(400).json({
          error:
            'Could not detect itemized rows from the scanned text. Please configure a free Gemini Vision API key for 99% accuracy on photo/PDF bills, or paste lines as: PartCode, Item Name, Qty, Rate.'
        });
      }
      scanEngine = fileBuffer ? 'ocr-text-fallback' : 'structured-text-parser';
    } else if (fileBuffer && !apiKey) {
      return res.status(400).json({
        error:
          'Gemini Vision API key is not configured and no OCR text was supplied. Enter your free Gemini API key in the Bill Scanner setup for 99% automatic accuracy.'
      });
    } else {
      return res.status(400).json({ error: 'Please upload a bill image/PDF, paste bill text, or run the sample bill.' });
    }

    const locations = await prisma.location.findMany({ orderBy: { id: 'asc' } });
    const targetLocation =
      locations.find((l) => l.id === requestedLocationId) || locations[0] || { id: 1, name: 'Main Shop' };

    const existingProducts = await prisma.product.findMany({
      include: { inventory: true, category: true }
    });

    let computedItemsTotal = 0;

    const matchedItems = (parsedData.items || []).map((item, index) => {
      const cleanPart = normalizeCode(item.part_number);
      const cleanDesc = (item.description || '').trim().toLowerCase();

      let matched: (typeof existingProducts)[number] | undefined;
      let matchConfidence = 0;
      let matchReason = 'New Part (Will Be Created)';

      // Tier 1: Exact Part Code / OEM / Barcode / SKU match (99-100%)
      if (cleanPart.length >= 2) {
        matched = existingProducts.find((p) => {
          const candidates = [p.code, p.oem_number, p.barcode, p.sku].map(normalizeCode).filter(Boolean);
          return candidates.includes(cleanPart);
        });
        if (matched) {
          matchConfidence = 99;
          matchReason = 'Exact Part Code / OEM Match';
        }
      }

      // Tier 2: Partial / Prefix Part Code match (95%)
      if (!matched && cleanPart.length >= 5) {
        matched = existingProducts.find((p) => {
          const candidates = [p.code, p.oem_number, p.barcode].map(normalizeCode).filter((c) => c.length >= 5);
          return candidates.some((c) => c.includes(cleanPart) || cleanPart.includes(c));
        });
        if (matched) {
          matchConfidence = 95;
          matchReason = 'Part Number Pattern Match';
        }
      }

      // Tier 3: Exact Name match (96%)
      if (!matched && cleanDesc) {
        matched = existingProducts.find((p) => p.name.trim().toLowerCase() === cleanDesc);
        if (matched) {
          matchConfidence = 96;
          matchReason = 'Exact Item Name Match';
        }
      }

      // Tier 4: High Token Overlap Description match (>= 0.72 similarity)
      const scoredCandidates = cleanDesc
        ? existingProducts
            .map((p) => {
              let score = tokenSimilarity(`${p.name} ${p.brand || ''}`, `${item.description} ${item.brand || ''}`);
              if (cleanPart && normalizeCode(p.code).includes(cleanPart.slice(0, 4))) score += 0.15;
              return { product: p, score };
            })
            .filter((entry) => entry.score >= 0.35)
            .sort((a, b) => b.score - a.score)
        : [];

      if (!matched && scoredCandidates.length > 0 && scoredCandidates[0].score >= 0.72) {
        matched = scoredCandidates[0].product;
        matchConfidence = Math.min(94, Math.round(78 + scoredCandidates[0].score * 16));
        matchReason = 'High-Confidence Name Match';
      }

      const qty = Math.max(1, Number(item.quantity) || 1);
      const unitRate = Number(item.unit_rate) || (item.line_total ? item.line_total / qty : 0);
      const lineTotal = Number(item.line_total) || qty * unitRate;
      computedItemsTotal += lineTotal;

      const branchInv = matched?.inventory?.find((inv) => inv.location_id === targetLocation.id);
      const currentStock = branchInv ? branchInv.quantity : 0;
      const totalAllBranchesStock = matched?.inventory?.reduce((acc, inv) => acc + inv.quantity, 0) || 0;

      let suggestedSellingPrice = matched?.selling_price || 0;
      if (item.mrp && item.mrp > unitRate) {
        suggestedSellingPrice = item.mrp;
      } else if (!suggestedSellingPrice || suggestedSellingPrice <= unitRate) {
        suggestedSellingPrice = Math.round(unitRate * 1.25);
      }

      const expectedLine = qty * unitRate;
      const mathOk = unitRate > 0 && Math.abs(expectedLine - lineTotal) <= Math.max(2, lineTotal * 0.03);
      const rawAiConf = Number(item.ai_confidence) || (scanEngine.startsWith('gemini') ? 98 : 88);
      const overallConfidence = Math.max(
        50,
        Math.min(100, Math.round((matched ? Math.max(rawAiConf, matchConfidence) : rawAiConf) - (mathOk ? 0 : 8)))
      );

      const suggestedMatches = scoredCandidates.slice(0, 3).map(({ product, score }) => ({
        id: product.id,
        name: product.name,
        code: product.code,
        oem_number: product.oem_number,
        selling_price: product.selling_price,
        purchase_price: product.purchase_price,
        current_stock: product.inventory?.find((i) => i.location_id === targetLocation.id)?.quantity || 0,
        similarity: Math.round(score * 100)
      }));

      return {
        temp_id: index + 1,
        part_number: (item.part_number || '').trim() || matched?.code || `PART-${Date.now().toString().slice(-4)}-${index + 1}`,
        description: (item.description || matched?.name || 'Automobile Spare Part').trim().toUpperCase(),
        brand: item.brand || matched?.brand || 'Standard',
        hsn_code: item.hsn_code || matched?.hsn_code || '8708',
        quantity: qty,
        purchase_rate: Math.round(unitRate * 100) / 100,
        gst_percent: Number(item.gst_percent ?? 18),
        mrp: item.mrp || null,
        selling_price: suggestedSellingPrice,
        line_total: Math.round(lineTotal * 100) / 100,
        is_new: !matched,
        matched_product_id: matched ? matched.id : null,
        matched_product_name: matched ? matched.name : null,
        matched_product_code: matched ? matched.code : null,
        current_stock: currentStock,
        all_branches_stock: totalAllBranchesStock,
        new_stock: currentStock + qty,
        match_confidence: overallConfidence,
        match_reason: matchReason,
        math_ok: mathOk,
        suggested_matches: suggestedMatches
      };
    });

    const grandTotal = Number(parsedData.grand_total) || computedItemsTotal;
    const isMathVerified = Math.abs(computedItemsTotal - grandTotal) <= Math.max(5, grandTotal * 0.02);

    return res.json({
      success: true,
      scan_engine: scanEngine,
      location_id: targetLocation.id,
      location_name: targetLocation.name,
      supplier_name: parsedData.supplier_name || 'Wholesale Auto Distributors',
      supplier_gst: parsedData.supplier_gst || '',
      invoice_number: parsedData.invoice_number || `INV-${Date.now().toString().slice(-6)}`,
      invoice_date: parsedData.invoice_date || new Date().toISOString().split('T')[0],
      grand_total: Math.round(grandTotal * 100) / 100,
      computed_total: Math.round(computedItemsTotal * 100) / 100,
      is_math_verified: isMathVerified,
      items_count: matchedItems.length,
      items: matchedItems
    });
  } catch (error: any) {
    console.error('Scan purchase bill error:', error);
    return res.status(500).json({ error: error.message || 'Failed to scan purchase bill' });
  }
};

export const commitInwardStock = async (req: Request, res: Response) => {
  try {
    const {
      supplier_name,
      supplier_mobile,
      invoice_number,
      invoice_date,
      location_id,
      items
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'No items provided for stock inward' });
    }

    const userId = (req as any).user?.id || 1;

    let supplier = await prisma.supplier.findFirst({
      where: {
        name: { equals: (supplier_name || 'Wholesale Supplier').trim(), mode: 'insensitive' }
      }
    });

    if (!supplier) {
      supplier = await prisma.supplier.create({
        data: {
          name: (supplier_name || 'Wholesale Supplier').trim(),
          mobile: supplier_mobile || `91${Date.now().toString().slice(-10)}`
        }
      });
    }

    const firstCategory = await prisma.category.findFirst();
    const defaultCategoryId = firstCategory ? firstCategory.id : 181;

    const requestedLocId = location_id ? Number(location_id) : null;
    const locations = await prisma.location.findMany({ orderBy: { id: 'asc' } });
    const targetLocation =
      locations.find((l) => l.id === requestedLocId) || locations[0] || { id: 1, name: 'Main Shop' };
    const targetLocationId = targetLocation.id;

    let totalBillAmount = 0;
    let finalInvoiceNum = (invoice_number || `PB-${Date.now().toString().slice(-6)}`).trim();
    let createdBillId = 0;
    const processedItems: any[] = [];

    await prisma.$transaction(async (tx) => {
      const existingBill = await tx.purchaseBill.findUnique({ where: { invoice_number: finalInvoiceNum } });
      if (existingBill) {
        finalInvoiceNum = `${finalInvoiceNum}-${Date.now().toString().slice(-4)}`;
      }

      const purchaseBill = await tx.purchaseBill.create({
        data: {
          supplier_id: supplier.id,
          invoice_number: finalInvoiceNum,
          date: invoice_date ? new Date(invoice_date) : new Date(),
          total_amount: 0,
          user_id: userId
        }
      });
      createdBillId = purchaseBill.id;

      for (const item of items) {
        const qty = Math.max(1, Number(item.quantity) || 1);
        const pRate = Number(item.purchase_rate) || 0;
        const sPrice = Number(item.selling_price) || Math.round(pRate * 1.25);
        const lineTotal = qty * pRate;
        totalBillAmount += lineTotal;

        let productId = item.matched_product_id ? Number(item.matched_product_id) : null;
        let finalCode = item.part_number;
        let finalName = item.description;
        let previousQty = 0;
        let newQty = qty;
        let wasNewProduct = false;

        if (productId) {
          const existingProd = await tx.product.findUnique({ where: { id: productId } });
          if (existingProd) {
            const updated = await tx.product.update({
              where: { id: productId },
              data: {
                purchase_price: pRate,
                selling_price: sPrice
              }
            });
            finalCode = updated.code;
            finalName = updated.name;

            const existingInv = await tx.inventory.findUnique({
              where: {
                product_id_location_id: {
                  product_id: productId,
                  location_id: targetLocationId
                }
              }
            });
            previousQty = existingInv ? existingInv.quantity : 0;
            newQty = previousQty + qty;

            await tx.inventory.upsert({
              where: {
                product_id_location_id: {
                  product_id: productId,
                  location_id: targetLocationId
                }
              },
              update: {
                quantity: { increment: qty }
              },
              create: {
                product_id: productId,
                location_id: targetLocationId,
                quantity: qty
              }
            });

            await tx.stockHistory.create({
              data: {
                product_id: productId,
                location_id: targetLocationId,
                action: 'Purchase',
                quantity: qty,
                previous_qty: previousQty,
                new_qty: newQty,
                user_id: userId,
                reference_type: 'PurchaseBill',
                reference_id: purchaseBill.id,
                notes: `AI Bill Scan (${finalInvoiceNum}) - ${supplier.name}`
              }
            });
          } else {
            productId = null;
          }
        }

        if (!productId) {
          wasNewProduct = true;
          const uniqueCode = item.part_number?.trim() || `PART-${Date.now().toString().slice(-6)}`;

          let verifiedCode = uniqueCode;
          const existingCode = await tx.product.findUnique({ where: { code: verifiedCode } });
          if (existingCode) {
            verifiedCode = `${uniqueCode}-${Math.floor(Math.random() * 900 + 100)}`;
          }

          const newProduct = await tx.product.create({
            data: {
              name: (item.description || 'Auto Spare Part').trim().toUpperCase(),
              code: verifiedCode,
              oem_number: item.part_number?.trim() || null,
              brand: item.brand?.trim() || null,
              hsn_code: item.hsn_code?.trim() || '8708',
              purchase_price: pRate,
              selling_price: sPrice,
              gst_rate: Number(item.gst_percent ?? 18),
              category_id: defaultCategoryId,
              min_stock: 5,
              unit: 'pcs'
            }
          });

          productId = newProduct.id;
          finalCode = newProduct.code;
          finalName = newProduct.name;
          previousQty = 0;
          newQty = qty;

          await tx.inventory.create({
            data: {
              product_id: productId,
              location_id: targetLocationId,
              quantity: qty
            }
          });

          await tx.stockHistory.create({
            data: {
              product_id: productId,
              location_id: targetLocationId,
              action: 'Purchase',
              quantity: qty,
              previous_qty: 0,
              new_qty: qty,
              user_id: userId,
              reference_type: 'PurchaseBill',
              reference_id: purchaseBill.id,
              notes: `AI Bill Scan New Part (${finalInvoiceNum}) - ${supplier.name}`
            }
          });
        }

        await tx.purchaseItem.create({
          data: {
            purchase_bill_id: purchaseBill.id,
            product_id: productId,
            quantity: qty,
            purchase_price: pRate,
            line_total: lineTotal
          }
        });

        processedItems.push({
          id: productId,
          name: finalName,
          code: finalCode,
          part_number: item.part_number || finalCode,
          brand: item.brand || '',
          is_new: wasNewProduct,
          previous_stock: previousQty,
          quantity: qty,
          new_stock: newQty,
          purchase_price: pRate,
          selling_price: sPrice,
          line_total: lineTotal
        });
      }

      await tx.purchaseBill.update({
        where: { id: purchaseBill.id },
        data: { total_amount: totalBillAmount }
      });
    });

    try {
      io.emit('stock_updated', { type: 'inward_stock', count: processedItems.length, location_id: targetLocationId });
    } catch (e) {
      // non-fatal if socket fails
    }

    return res.json({
      success: true,
      message: `Successfully inwarded ${processedItems.length} items into ${targetLocation.name}!`,
      purchase_bill_id: createdBillId,
      invoice_number: finalInvoiceNum,
      supplier_name: supplier.name,
      location_id: targetLocationId,
      location_name: targetLocation.name,
      total_amount: totalBillAmount,
      items: processedItems
    });
  } catch (error: any) {
    console.error('Commit inward stock error:', error);
    return res.status(500).json({ error: error.message || 'Failed to commit inward stock' });
  }
};

function getSampleAutoPartsInvoice(): ParsedBillData {
  return {
    supplier_name: 'NATIONAL AUTO SPARES & DISTRIBUTORS',
    supplier_gst: '27AABCN1234F1Z8',
    invoice_number: `NAS-2026-${Math.floor(1000 + Math.random() * 9000)}`,
    invoice_date: new Date().toISOString().split('T')[0],
    subtotal: 10220,
    tax_amount: 0,
    grand_total: 10220,
    items: [
      {
        part_number: '0 242 135 515',
        description: 'BOSCH SPARK PLUG NICKEL (SET OF 4)',
        brand: 'Bosch',
        hsn_code: '8511',
        quantity: 10,
        unit_rate: 340,
        gst_percent: 18,
        mrp: 450,
        line_total: 3400,
        ai_confidence: 99
      },
      {
        part_number: 'CASTROL-GTX-15W40-3L',
        description: 'CASTROL GTX ESSENTIAL 15W-40 DIESEL ENGINE OIL 3.5L',
        brand: 'Castrol',
        hsn_code: '2710',
        quantity: 4,
        unit_rate: 980,
        gst_percent: 18,
        mrp: 1250,
        line_total: 3920,
        ai_confidence: 99
      },
      {
        part_number: '58510-1J000',
        description: 'HYUNDAI i20 BRAKE MASTER CYLINDER ASSY',
        brand: 'Hyundai OEM',
        hsn_code: '8708',
        quantity: 2,
        unit_rate: 1450,
        gst_percent: 18,
        mrp: 1890,
        line_total: 2900,
        ai_confidence: 99
      }
    ]
  };
}
