import { Request, Response } from 'express';
import { prisma, io } from '../index';

interface ParsedBillItem {
  sr_no?: number | null;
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
  printed_item_count?: number | null;
  subtotal?: number;
  tax_amount?: number;
  grand_total: number;
  items: ParsedBillItem[];
}

interface FilePart {
  buffer: Buffer;
  mimeType: string;
}

const GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-pro', 'gemini-1.5-flash-latest'];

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

function evaluateExtractionAudit(parsed: ParsedBillData) {
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const serials = items
    .map((it) => Number(it.sr_no))
    .filter((n) => Number.isInteger(n) && n > 0 && n < 500)
    .sort((a, b) => a - b);

  const serialGaps: number[] = [];
  if (serials.length >= 2) {
    const maxSr = Math.max(serials[serials.length - 1], Number(parsed.printed_item_count) || 0);
    const serialSet = new Set(serials);
    for (let s = 1; s <= maxSr; s++) {
      if (!serialSet.has(s)) serialGaps.push(s);
    }
  }

  let itemsSum = 0;
  let badMathRows = 0;
  for (const it of items) {
    const qty = Math.max(1, Number(it.quantity) || 1);
    const rate = Number(it.unit_rate) || 0;
    const disc = Number(it.discount_percent) || 0;
    const netExpected = qty * rate * (1 - disc / 100);
    const lt = Number(it.line_total) || netExpected;
    itemsSum += lt;
    if (rate <= 0 || (Math.abs(netExpected - lt) > Math.max(3, lt * 0.05) && Math.abs(qty * rate - lt) > Math.max(3, lt * 0.05))) {
      badMathRows++;
    }
  }

  const printedSub = Number(parsed.subtotal) || 0;
  const printedGrand = Number(parsed.grand_total) || 0;
  const targetRef = printedSub > 0 && Math.abs(itemsSum - printedSub) < Math.abs(itemsSum - printedGrand) ? printedSub : printedGrand;
  const totalDiff = targetRef > 0 ? Math.abs(itemsSum - targetRef) : 0;
  const totalDiffPct = targetRef > 0 ? (totalDiff / targetRef) * 100 : 0;

  const missingCount =
    parsed.printed_item_count && parsed.printed_item_count > items.length
      ? parsed.printed_item_count - items.length
      : 0;

  const needsSecondPass =
    items.length === 0 ||
    serialGaps.length > 0 ||
    missingCount > 0 ||
    badMathRows > 0 ||
    totalDiffPct > 3;

  // Higher score = better extraction quality
  const qualityScore =
    items.length * 10 - serialGaps.length * 40 - missingCount * 40 - badMathRows * 25 - totalDiffPct * 5;

  return {
    serialGaps,
    missingCount,
    badMathRows,
    itemsSum,
    totalDiff,
    totalDiffPct,
    needsSecondPass,
    qualityScore
  };
}

async function callGeminiOnce(
  apiKey: string,
  model: string,
  files: FilePart[],
  prompt: string,
  temperature = 0.05
): Promise<ParsedBillData> {
  const parts: any[] = [{ text: prompt }];
  for (const f of files) {
    parts.push({
      inline_data: {
        mime_type: f.mimeType,
        data: f.buffer.toString('base64')
      }
    });
  }

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const aiResponse = await fetch(geminiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        response_mime_type: 'application/json',
        temperature,
        maxOutputTokens: 32768
      }
    })
  });

  if (!aiResponse.ok) {
    const errText = await aiResponse.text();
    if (aiResponse.status === 400 || aiResponse.status === 401 || aiResponse.status === 403) {
      throw new Error(`Invalid or unauthorized Gemini API key (${aiResponse.status})`);
    }
    throw new Error(`${model}: ${errText}`);
  }

  const aiJson: any = await aiResponse.json();
  const rawText = aiJson.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error(`${model}: Empty response`);
  }

  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned);
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error(`${model}: Missing items array in AI response`);
  }

  return parsed;
}

async function extractWithGemini(
  apiKey: string,
  files: FilePart[]
): Promise<{ parsed: ParsedBillData; modelUsed: string; passesRun: number }> {
  const pass1Prompt = `You are a 99.9% accuracy OCR and Indian automobile spare parts wholesale GST tax invoice extraction engine.
Carefully inspect EVERY page and EVERY single line item row (even long 40 to 100 row bills) of this supplier purchase bill.

STRICT ZERO-OMISSION & INDIAN TALLY INVOICE RULES:
1. Extract EVERY item row printed on the bill (do not stop after 3 or 10 rows — extract ALL 20, 40, 60+ rows from S.No 1 to the final row). Record printed_item_count if visible.
2. Ignore handwritten red/blue pen ticks, slashes, stars, and handwritten notes overlaid on printed numbers — read the PRINTED text underneath them carefully.
3. Preserve OEM / Manufacturer Part Numbers: on Indian Tally spare-parts invoices, "Description of Goods" often starts with a distributor/brand prefix + Part Code (e.g. "SM KT-2268UZ", "IN 51105", "UM AF2125PM", "EN 2610300401", "SKF 6004/VU350-RS1/MT33F9", "ROLON CBK SET TP 018"). Put that exact part code in "part_number" and the full item description in "description".
4. If an item description wraps onto a second line (without HSN/Qty/Amount on the continuation line), merge the continuation text into the same item's description rather than splitting or skipping rows.
5. Distinguish HSN/SAC (4-8 digits like 83012000), GST Rate (e.g. 18%), Quantity (e.g. 1 Nos, 15 Nos), printed Rate, Disc. % (e.g. 33%, 43%, 50%), and final Amount.
6. Set unit_rate to the effective NET purchase rate per unit (matching line_total / quantity when GST/discount are accounted for, or printed rate after discount), record discount_percent & gst_percent, and set line_total to the exact Amount column printed on that row.
7. Set ai_confidence (0..100) honestly per item.

Return ONLY valid JSON (no markdown fences) matching this exact schema:
{
  "supplier_name": "string",
  "supplier_gst": "string or null",
  "invoice_number": "string",
  "invoice_date": "YYYY-MM-DD or null",
  "printed_item_count": number or null,
  "subtotal": number,
  "tax_amount": number,
  "grand_total": number,
  "items": [
    {
      "sr_no": number or null,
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
  let workingModel = '';
  let pass1Result: ParsedBillData | null = null;

  for (const model of GEMINI_MODELS) {
    try {
      pass1Result = await callGeminiOnce(apiKey, model, files, pass1Prompt, 0.05);
      workingModel = model;
      break;
    } catch (err: any) {
      lastError = err.message || lastError;
      if (lastError.includes('Invalid or unauthorized Gemini API key')) {
        throw err;
      }
    }
  }

  if (!pass1Result) {
    throw new Error(lastError);
  }

  const audit1 = evaluateExtractionAudit(pass1Result);
  if (!audit1.needsSecondPass) {
    return { parsed: pass1Result, modelUsed: workingModel, passesRun: 1 };
  }

  // Pass 2: Surgical Self-Audit & Missing Row Recovery
  try {
    const auditPrompt = `AUDIT & SELF-CORRECTION PASS (Target 99.9% Accuracy):
In Pass 1, you extracted ${pass1Result.items.length} items with sum ₹${Math.round(audit1.itemsSum)}.
Detected issues that MUST be checked against the invoice image(s):
- Serial number gaps detected: ${audit1.serialGaps.length > 0 ? audit1.serialGaps.join(', ') : 'None'}
- Missing rows vs printed count: ${audit1.missingCount}
- Rows with Qty × Rate math mismatch: ${audit1.badMathRows}
- Sum difference vs invoice total (₹${pass1Result.grand_total || pass1Result.subtotal}): ₹${Math.round(audit1.totalDiff)} (${audit1.totalDiffPct.toFixed(1)}%)

Here is the Pass 1 extraction to audit line-by-line against the image(s):
${JSON.stringify(pass1Result)}

Re-read EVERY line of the invoice image(s) carefully from Sr. No. 1 to the last row.
Recover any skipped items, fix any misread part codes, quantities, discounts, or rates so EVERY serial number and total reconciles accurately.
Return ONLY the complete corrected JSON matching the exact schema.`;

    const auditModel = workingModel.includes('2.5-flash') ? 'gemini-2.5-pro' : workingModel;
    let pass2Result: ParsedBillData | null = null;

    try {
      pass2Result = await callGeminiOnce(apiKey, auditModel, files, auditPrompt, 0.0);
    } catch {
      pass2Result = await callGeminiOnce(apiKey, workingModel, files, auditPrompt, 0.0);
    }

    if (pass2Result) {
      const audit2 = evaluateExtractionAudit(pass2Result);
      if (audit2.qualityScore >= audit1.qualityScore) {
        return { parsed: pass2Result, modelUsed: `${workingModel} + ${auditModel}`, passesRun: 2 };
      }
    }
  } catch (auditErr) {
    console.warn('Gemini Pass 2 audit non-fatal error:', auditErr);
  }

  return { parsed: pass1Result, modelUsed: workingModel, passesRun: 2 };
}

async function extractWithOpenAI(
  apiKey: string,
  files: FilePart[]
): Promise<{ parsed: ParsedBillData; modelUsed: string; passesRun: number }> {
  const content: any[] = [
    {
      type: 'text',
      text: `Extract ALL items from this automobile spare parts supplier invoice into strict JSON with keys: supplier_name, supplier_gst, invoice_number, invoice_date (YYYY-MM-DD), printed_item_count, subtotal, tax_amount, grand_total, items ([{sr_no, part_number, description, brand, hsn_code, quantity, unit_rate, discount_percent, gst_percent, mrp, line_total, ai_confidence}]). Never skip any line.`
    }
  ];

  for (const f of files) {
    if (f.mimeType.startsWith('image/')) {
      content.push({
        type: 'image_url',
        image_url: {
          url: `data:${f.mimeType};base64,${f.buffer.toString('base64')}`,
          detail: 'high'
        }
      });
    }
  }

  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      temperature: 0.05,
      messages: [{ role: 'user', content }]
    })
  });

  if (!resp.ok) {
    throw new Error(`OpenAI Vision failed (${resp.status}): ${await resp.text()}`);
  }

  const json: any = await resp.json();
  const parsed = JSON.parse(json.choices?.[0]?.message?.content || '{}');
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('OpenAI Vision returned invalid invoice JSON');
  }
  return { parsed, modelUsed: 'gpt-4o-mini', passesRun: 1 };
}

interface ColumnMap {
  sr?: number;
  part?: number;
  desc?: number;
  hsn?: number;
  qty?: number;
  rate?: number;
  disc?: number;
  gst?: number;
  mrp?: number;
  amount?: number;
}

function detectColumnHeaders(cells: string[]): ColumnMap | null {
  // Never confuse an actual item line containing decimals or 4+ digit codes with a header row
  if (cells.some((c) => /\d{4,}|\.\d{2}/.test(c))) return null;

  const map: ColumnMap = {};
  const mappedRoles = new Set<string>();
  cells.forEach((raw, idx) => {
    const c = raw.toLowerCase().trim();
    if (/^(sr|sl|s\.?no|#)$/.test(c)) { map.sr = idx; mappedRoles.add('sr'); }
    else if (/(part\s*no|part\s*code|item\s*code|oem|sku|code)/.test(c)) { map.part = idx; mappedRoles.add('part'); }
    else if (/(desc|particular|item\s*name|product|material)/.test(c)) { map.desc = idx; mappedRoles.add('desc'); }
    else if (/(hsn|sac)/.test(c)) { map.hsn = idx; mappedRoles.add('hsn'); }
    else if (/^(qty|qnty|quantity|pcs|nos)$/.test(c)) { map.qty = idx; mappedRoles.add('qty'); }
    else if (/^mrp$/.test(c)) { map.mrp = idx; mappedRoles.add('mrp'); }
    else if (/(rate|price|unit\s*price|basic)/.test(c) && !/gst|tax/.test(c)) { map.rate = idx; mappedRoles.add('rate'); }
    else if (/(disc)/.test(c)) { map.disc = idx; mappedRoles.add('disc'); }
    else if (/(gst|tax\s*%)/.test(c) && !/amt|amount|total|gstin/.test(c)) { map.gst = idx; mappedRoles.add('gst'); }
    else if (/(amount|amt|total|net\s*val|taxable)/.test(c)) { map.amount = idx; mappedRoles.add('amount'); }
  });
  return mappedRoles.size >= 2 && (map.qty !== undefined || map.rate !== undefined || map.amount !== undefined) ? map : null;
}

function parseNumericToken(val?: string): number {
  if (!val) return NaN;
  const cleaned = val.replace(/[₹,\s]/g, '').replace(/(pcs|nos|pc|set|ltr|pkt|box|%|rs\.?)/gi, '').trim();
  if (!cleaned) return NaN;
  const num = Number(cleaned);
  return isNaN(num) ? NaN : num;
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

  for (const line of lines.slice(0, 18)) {
    const cleanLine = line.replace(/\s*\|\s*/g, ' ');
    const gstMatch = cleanLine.match(/\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1})\b/i);
    if (gstMatch && !supplierGst) supplierGst = gstMatch[1].toUpperCase();

    const invMatch = cleanLine.match(/(?:inv(?:oice)?|bill)\s*(?:no|num|number|#|:|\.)*\s*[:#\-]?\s*([A-Z0-9\-\/]{3,28})/i);
    if (invMatch && !/date|total|amount|tax|gst/i.test(invMatch[1])) {
      invoiceNumber = invMatch[1].toUpperCase();
    }

    const dateMatch = cleanLine.match(/\b(\d{4}[-\/]\d{2}[-\/]\d{2}|\d{2}[-\/]\d{2}[-\/]\d{4})\b/);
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
      cleanLine.length >= 4 &&
      !/tax\s*invoice|invoice|bill|gstin|date|page|qty|rate|amount|sl\s*no|sr\.?\s*no|buyer|consignee|original/i.test(cleanLine)
    ) {
      supplierName = cleanLine.replace(/[^a-zA-Z0-9\s&\.\-]/g, '').trim().slice(0, 65) || supplierName;
    }
  }

  for (const line of lines) {
    const cleanLine = line.replace(/\s*\|\s*/g, ' ');
    const totMatch = cleanLine.match(/(?:grand\s*total|net\s*payable|net\s*amount|bill\s*amount|invoice\s*total|total\s*amount)\s*[:=\-]?\s*(?:rs\.?|₹)?\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    if (totMatch) {
      const parsed = parseFloat(totMatch[1].replace(/,/g, ''));
      if (parsed > 0) grandTotal = parsed;
    }
  }

  const parsedItems: ParsedBillItem[] = [];
  const skipRegex = /^(sr\.?\s*no|sl\.?\s*no|s\.no|item\s*name|part\s*no|description|particulars|hsn|gstin|sub\s*total|cgst|sgst|igst|grand\s*total|round\s*off|bank\s*details|terms|authorized|declaration|e\.?\s*&\s*o\.?e)/i;

  let activeHeaders: ColumnMap | null = null;

  for (const line of lines) {
    // Strip thousands-separator commas inside numbers (e.g. 1,283.00 -> 1283.00) before CSV column splitting
    const normalizedCommas = line.replace(/(\d),(?=\d{2,3}\b)/g, '$1');
    const delimited = normalizedCommas.split(/\s*[|\t,]\s*/).filter((c) => c !== '');
    if (delimited.length >= 3) {
      const detected = detectColumnHeaders(delimited);
      if (detected) {
        activeHeaders = detected;
        continue;
      }
    }

    if (skipRegex.test(line)) continue;

    // 1) Header-guided multi-column parsing (PDF vector rows & structured tables)
    if (activeHeaders && delimited.length >= 4) {
      const srVal = activeHeaders.sr !== undefined ? parseNumericToken(delimited[activeHeaders.sr]) : NaN;
      const qtyVal = activeHeaders.qty !== undefined ? parseNumericToken(delimited[activeHeaders.qty]) : NaN;
      const rateVal = activeHeaders.rate !== undefined ? parseNumericToken(delimited[activeHeaders.rate]) : NaN;
      const discVal = activeHeaders.disc !== undefined ? parseNumericToken(delimited[activeHeaders.disc]) : 0;
      const gstVal = activeHeaders.gst !== undefined ? parseNumericToken(delimited[activeHeaders.gst]) : 18;
      const mrpVal = activeHeaders.mrp !== undefined ? parseNumericToken(delimited[activeHeaders.mrp]) : NaN;
      const amtVal = activeHeaders.amount !== undefined ? parseNumericToken(delimited[activeHeaders.amount]) : NaN;
      const hsnCell = activeHeaders.hsn !== undefined ? delimited[activeHeaders.hsn]?.trim() : '';
      const partCell = activeHeaders.part !== undefined ? delimited[activeHeaders.part]?.trim() : '';
      const descCell = activeHeaders.desc !== undefined ? delimited[activeHeaders.desc]?.trim() : '';

      const effectiveQty = !isNaN(qtyVal) && qtyVal > 0 ? Math.round(qtyVal) : 1;
      const effectiveRate = !isNaN(rateVal) && rateVal > 0
        ? rateVal
        : !isNaN(amtVal) && effectiveQty > 0
        ? amtVal / effectiveQty
        : NaN;

      if (!isNaN(effectiveRate) && effectiveRate > 0 && (descCell || partCell)) {
        const netRate = !isNaN(discVal) && discVal > 0 && discVal < 90
          ? Math.round(effectiveRate * (1 - discVal / 100) * 100) / 100
          : effectiveRate;
        const lineTotal = !isNaN(amtVal) && amtVal > 0 ? amtVal : Math.round(effectiveQty * netRate * 100) / 100;

        parsedItems.push({
          sr_no: !isNaN(srVal) && srVal > 0 ? Math.round(srVal) : null,
          part_number: partCell.toUpperCase(),
          description: (descCell || partCell).toUpperCase(),
          hsn_code: /^\d{4,8}$/.test(hsnCell || '') ? hsnCell : undefined,
          quantity: effectiveQty,
          unit_rate: netRate,
          discount_percent: !isNaN(discVal) ? discVal : 0,
          gst_percent: !isNaN(gstVal) && gstVal <= 40 ? gstVal : 18,
          mrp: !isNaN(mrpVal) && mrpVal > 0 ? mrpVal : null,
          line_total: lineTotal,
          ai_confidence: 98
        });
        continue;
      }
    }

    // 2) Delimited table row (CSV / TSV / Pipe without matched header)
    if (delimited.length >= 3) {
      const nums = delimited.map((c) => parseNumericToken(c));
      const lastIdx = delimited.length - 1;
      if (!isNaN(nums[lastIdx]) && !isNaN(nums[lastIdx - 1])) {
        if (delimited.length >= 4 && !isNaN(nums[lastIdx - 2]) && nums[lastIdx - 2] > 0) {
          const qty = nums[lastIdx - 2];
          const rate = nums[lastIdx - 1];
          const tot = nums[lastIdx];
          if (Math.abs(qty * rate - tot) <= Math.max(5, tot * 0.3)) {
            const firstIsSr = !isNaN(nums[0]) && nums[0] > 0 && nums[0] < 500;
            const startIdx = firstIsSr ? 1 : 0;
            const remainingText = delimited.slice(startIdx, lastIdx - 2).filter((c) => !/^\d{4,8}$/.test(c));
            const partNo = remainingText.length >= 2 && /[0-9]/.test(remainingText[0]) ? remainingText[0].trim() : '';
            const desc = (partNo ? remainingText.slice(1) : remainingText).join(' ').trim();
            if (desc) {
              parsedItems.push({
                sr_no: firstIsSr ? Math.round(nums[0]) : null,
                part_number: partNo.toUpperCase(),
                description: desc.toUpperCase(),
                quantity: Math.max(1, Math.round(qty)),
                unit_rate: rate,
                line_total: tot,
                ai_confidence: 96
              });
              continue;
            }
          }
        }
        const qty = nums[lastIdx - 1];
        const rate = nums[lastIdx];
        if (qty > 0 && qty < 5000 && rate > 0) {
          const firstIsSr = !isNaN(nums[0]) && nums[0] > 0 && nums[0] < 500;
          const startIdx = firstIsSr ? 1 : 0;
          const textCols = delimited.slice(startIdx, lastIdx - 1).filter((c) => !/^\d{4,8}$/.test(c));
          const partNo = textCols.length >= 2 && /[0-9]/.test(textCols[0]) ? textCols[0].trim() : '';
          const desc = (partNo ? textCols.slice(1) : textCols).join(' ').trim();
          if (desc) {
            parsedItems.push({
              sr_no: firstIsSr ? Math.round(nums[0]) : null,
              part_number: partNo.toUpperCase(),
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

    // 3) Indian Tally / Busy GST Spare-Parts Row Anchored by HSN (8-digit HSN or 4-8 digit HSN before GST%)
    const cleanTextRow = line.replace(/\s*\|\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
    const hsnRowMatch = cleanTextRow.match(
      /^(?:(\d{1,3})\s+)?(.+?)\s+(\d{8}|\d{4,7}(?=\s+\d{1,2}\s*%))\s+(?:\d{1,2}\s*%?\s+)?(.+)$/i
    );
    if (hsnRowMatch) {
      const srVal = hsnRowMatch[1] ? parseInt(hsnRowMatch[1], 10) : null;
      const leftDesc = hsnRowMatch[2].trim();
      const hsnCode = hsnRowMatch[3];
      const rightPart = hsnRowMatch[4];

      // Extract numeric values from right side (ignoring unit words like Nos/Pcs/per)
      const rightTokens = rightPart
        .replace(/%/g, ' % ')
        .split(/\s+/)
        .filter(Boolean);

      const numValues: { val: number; isPercent: boolean; raw: string }[] = [];
      for (let t = 0; t < rightTokens.length; t++) {
        const tok = rightTokens[t];
        const parsed = parseFloat(tok.replace(/,/g, ''));
        if (!isNaN(parsed)) {
          const nextIsPct = rightTokens[t + 1] === '%' || tok.endsWith('%');
          numValues.push({ val: parsed, isPercent: nextIsPct, raw: tok });
        }
      }

      if (leftDesc.length >= 3 && numValues.length >= 2) {
        const lineTotal = numValues[numValues.length - 1].val;
        const pctTokens = numValues.filter((n) => n.isPercent && n.val <= 70).map((n) => n.val);
        const nonPctTokens = numValues.slice(0, -1).filter((n) => !n.isPercent);

        const discPct = pctTokens.length > 0 ? pctTokens[pctTokens.length - 1] : 0;
        let qty = 1;
        let rate = 0;

        if (nonPctTokens.length >= 2) {
          qty = Math.max(1, Math.round(nonPctTokens[0].val));
          rate = nonPctTokens[nonPctTokens.length - 1].val;
        } else if (nonPctTokens.length === 1) {
          rate = nonPctTokens[0].val;
        }

        // Cross-check net rate after discount (+ tax exclusion if applicable)
        const discFactor = discPct > 0 && discPct < 90 ? 1 - discPct / 100 : 1;
        let netRate = rate > 0 ? Math.round(rate * discFactor * 100) / 100 : 0;
        if (rate > 0 && lineTotal > 0) {
          const taxExclRate = Math.round(((rate * discFactor) / 1.18) * 100) / 100;
          if (Math.abs(taxExclRate * qty - lineTotal) < Math.abs(netRate * qty - lineTotal)) {
            netRate = taxExclRate;
          }
          // Recover quantity mathematically if OCR misread qty (e.g. red pen tick turned 4 into 1)
          const solvedQty = Math.round(lineTotal / Math.max(1, netRate));
          if (solvedQty >= 1 && solvedQty <= 500 && Math.abs(solvedQty * netRate - lineTotal) <= Math.max(3, lineTotal * 0.03)) {
            qty = solvedQty;
          }
        }
        if (netRate <= 0 && lineTotal > 0) netRate = Math.round((lineTotal / qty) * 100) / 100;

        const descTokens = leftDesc.split(/\s+/);
        let partNo = '';
        if (descTokens.length >= 2 && /^(SM|IN|UM|EN|SKF|ZDX|ROLON|TVS|MND|BOSCH)$/i.test(descTokens[0])) {
          partNo = `${descTokens[0]} ${descTokens[1]}`.toUpperCase();
        } else if (descTokens.length >= 1 && /[0-9\-]/.test(descTokens[0])) {
          partNo = descTokens[0].toUpperCase();
        }

        if (lineTotal > 0 && netRate > 0) {
          parsedItems.push({
            sr_no: srVal,
            part_number: partNo,
            description: leftDesc.toUpperCase(),
            hsn_code: hsnCode,
            quantity: qty,
            unit_rate: netRate,
            discount_percent: discPct,
            gst_percent: 18,
            line_total: lineTotal,
            ai_confidence: 88
          });
          continue;
        }
      }
    }

    // 4) Free-text OCR row fallback: [sr] [part] <description> [hsn] <qty> [unit] <rate> [<total>]
    const rowMatch = cleanTextRow.match(
      /^(?:(\d{1,3})[\.\)\s]+)?([A-Z0-9][A-Z0-9\-]{3,20}\s+)?(.+?)(?:\s+\d{4,8})?\s+(\d+(?:\.\d+)?)\s*(?:pcs|nos|pc|set|ltr|pkt|box)?\s+(?:rs\.?|₹)?(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?:\s+(?:rs\.?|₹)?(\d+(?:,\d{3})*(?:\.\d{1,2})?))?$/i
    );
    if (rowMatch) {
      const srNo = rowMatch[1] ? parseInt(rowMatch[1], 10) : null;
      const partCandidate = (rowMatch[2] || '').trim();
      const desc = (rowMatch[3] || '').trim();
      const qty = parseFloat(rowMatch[4]);
      const n1 = parseFloat(rowMatch[5].replace(/,/g, ''));
      const n2 = rowMatch[6] ? parseFloat(rowMatch[6].replace(/,/g, '')) : null;

      if (desc.length >= 3 && qty > 0 && qty < 5000 && n1 > 0) {
        const unitRate = n1;
        const lineTotal = n2 && n2 >= unitRate * qty * 0.5 ? n2 : qty * unitRate;
        parsedItems.push({
          sr_no: srNo,
          part_number: /\d/.test(partCandidate) ? partCandidate.toUpperCase() : '',
          description: desc.toUpperCase(),
          quantity: Math.max(1, Math.round(qty)),
          unit_rate: unitRate,
          line_total: lineTotal,
          ai_confidence: 88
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
    const files: FilePart[] = [];
    const reqFiles = (req as any).files;

    if (req.file) {
      files.push({ buffer: req.file.buffer, mimeType: req.file.mimetype });
    } else if (reqFiles) {
      if (Array.isArray(reqFiles.billFile)) {
        for (const f of reqFiles.billFile) files.push({ buffer: f.buffer, mimeType: f.mimetype });
      }
      if (Array.isArray(reqFiles.billFiles)) {
        for (const f of reqFiles.billFiles) files.push({ buffer: f.buffer, mimeType: f.mimetype });
      }
    } else if (req.body.imageBase64) {
      const base64Data = req.body.imageBase64.replace(/^data:[^;]+;base64,/, '');
      files.push({
        buffer: Buffer.from(base64Data, 'base64'),
        mimeType: req.body.mimeType || 'image/jpeg'
      });
    }

    const rawText = typeof req.body.rawText === 'string' ? req.body.rawText.trim() : '';
    const sourceHint = typeof req.body.sourceHint === 'string' ? req.body.sourceHint.trim() : '';
    const geminiKey = ((req.headers['x-gemini-api-key'] as string) || process.env.GEMINI_API_KEY || '').trim();
    const openAiKey = ((req.headers['x-openai-api-key'] as string) || process.env.OPENAI_API_KEY || '').trim();
    const isDemo = req.body.isDemo === true || req.body.isDemo === 'true';
    const requestedLocationId = req.body.location_id ? Number(req.body.location_id) : null;

    let parsedData: ParsedBillData;
    let scanEngine = 'demo';
    let passesRun = 1;

    if (isDemo) {
      parsedData = getSampleAutoPartsInvoice();
      scanEngine = 'sample-demo';
    } else if (files.length > 0 && geminiKey) {
      const result = await extractWithGemini(geminiKey, files);
      parsedData = result.parsed;
      passesRun = result.passesRun;
      scanEngine = `gemini-vision (${result.modelUsed}, ${passesRun}-pass audit)`;
    } else if (files.length > 0 && openAiKey) {
      const result = await extractWithOpenAI(openAiKey, files);
      parsedData = result.parsed;
      passesRun = result.passesRun;
      scanEngine = `openai-vision (${result.modelUsed})`;
    } else if (rawText) {
      parsedData = parseInvoiceFromRawText(rawText);
      if (parsedData.items.length === 0) {
        return res.status(400).json({
          error:
            'Could not detect itemized rows from the scanned text. Add a Gemini API key for 99% AI Vision accuracy on any bill photo, or paste rows as: PartCode, Item Name, Qty, Rate.'
        });
      }
      scanEngine =
        sourceHint === 'pdf-vector'
          ? 'pdf-vector-table (exact digital text)'
          : sourceHint === 'ocr-enhanced'
          ? 'ocr-enhanced-table'
          : 'structured-text-parser';
    } else if (files.length > 0 && !geminiKey && !openAiKey) {
      return res.status(400).json({
        error:
          'No AI Vision API key configured (GEMINI_API_KEY / OPENAI_API_KEY). Triggering client OCR/PDF fallback or add your free Gemini key for 99% vision accuracy.'
      });
    } else {
      return res.status(400).json({ error: 'Please upload bill image/PDF, paste bill text, or run the sample bill.' });
    }

    const locations = await prisma.location.findMany({ orderBy: { id: 'asc' } });
    const targetLocation =
      locations.find((l) => l.id === requestedLocationId) || locations[0] || { id: 1, name: 'Main Shop' };

    const existingProducts = await prisma.product.findMany({
      include: { inventory: true, category: true }
    });

    const auditStats = evaluateExtractionAudit(parsedData);
    let computedItemsTotal = 0;

    const matchedItems = (parsedData.items || []).map((item, index) => {
      const cleanPart = normalizeCode(item.part_number);
      const strippedPart = cleanPart.replace(/^(SM|IN|UM|EN|ZDX|SKF)/, '');
      const cleanDesc = (item.description || '').trim().toLowerCase();

      let matched: (typeof existingProducts)[number] | undefined;
      let matchConfidence = 0;
      let matchReason = 'New Part (Will Be Created)';

      if (cleanPart.length >= 2) {
        matched = existingProducts.find((p) => {
          const candidates = [p.code, p.oem_number, p.barcode, p.sku].map(normalizeCode).filter(Boolean);
          return candidates.includes(cleanPart) || (strippedPart.length >= 4 && candidates.includes(strippedPart));
        });
        if (matched) {
          matchConfidence = 99;
          matchReason = 'Exact Part Code / OEM Match';
        }
      }

      if (!matched && cleanPart.length >= 5) {
        matched = existingProducts.find((p) => {
          const candidates = [p.code, p.oem_number, p.barcode].map(normalizeCode).filter((c) => c.length >= 5);
          return candidates.some(
            (c) =>
              c.includes(cleanPart) ||
              cleanPart.includes(c) ||
              (strippedPart.length >= 5 && (c.includes(strippedPart) || strippedPart.includes(c)))
          );
        });
        if (matched) {
          matchConfidence = 95;
          matchReason = 'Part Number Pattern Match';
        }
      }

      if (!matched && cleanDesc) {
        matched = existingProducts.find((p) => p.name.trim().toLowerCase() === cleanDesc);
        if (matched) {
          matchConfidence = 96;
          matchReason = 'Exact Item Name Match';
        }
      }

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
      const rawRate = Number(item.unit_rate) || (item.line_total ? item.line_total / qty : 0);
      const disc = Number(item.discount_percent) || 0;
      const lineTotal = Number(item.line_total) || qty * rawRate * (1 - disc / 100);
      const effectiveRate = lineTotal > 0 && qty > 0 && Math.abs(qty * rawRate - lineTotal) > Math.max(2, lineTotal * 0.03)
        ? Math.round((lineTotal / qty) * 100) / 100
        : rawRate;
      computedItemsTotal += lineTotal;

      const branchInv = matched?.inventory?.find((inv) => inv.location_id === targetLocation.id);
      const currentStock = branchInv ? branchInv.quantity : 0;
      const totalAllBranchesStock = matched?.inventory?.reduce((acc, inv) => acc + inv.quantity, 0) || 0;

      let suggestedSellingPrice = matched?.selling_price || 0;
      if (item.mrp && item.mrp > effectiveRate) {
        suggestedSellingPrice = item.mrp;
      } else if (!suggestedSellingPrice || suggestedSellingPrice <= effectiveRate) {
        suggestedSellingPrice = Math.round(effectiveRate * 1.25);
      }

      const expectedLine = qty * effectiveRate;
      const mathOk = effectiveRate > 0 && Math.abs(expectedLine - lineTotal) <= Math.max(3, lineTotal * 0.04);
      const rawAiConf = Number(item.ai_confidence) || (scanEngine.includes('vision') || scanEngine.includes('pdf-vector') ? 99 : 88);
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
        sr_no: item.sr_no || index + 1,
        part_number: (item.part_number || '').trim() || matched?.code || `PART-${Date.now().toString().slice(-4)}-${index + 1}`,
        description: (item.description || matched?.name || 'Automobile Spare Part').trim().toUpperCase(),
        brand: item.brand || matched?.brand || 'Standard',
        hsn_code: item.hsn_code || matched?.hsn_code || '8708',
        quantity: qty,
        purchase_rate: Math.round(effectiveRate * 100) / 100,
        discount_percent: disc,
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
    const avgConfidence = matchedItems.length > 0
      ? Math.round(matchedItems.reduce((s, it) => s + it.match_confidence, 0) / matchedItems.length)
      : 0;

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
      audit_report: {
        passes_run: passesRun,
        serial_gaps: auditStats.serialGaps,
        missing_count: auditStats.missingCount,
        bad_math_rows: auditStats.badMathRows,
        avg_confidence: avgConfidence
      },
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
    printed_item_count: 3,
    subtotal: 10220,
    tax_amount: 0,
    grand_total: 10220,
    items: [
      {
        sr_no: 1,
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
        sr_no: 2,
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
        sr_no: 3,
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
