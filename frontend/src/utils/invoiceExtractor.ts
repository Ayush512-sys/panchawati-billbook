export interface PdfExtractionResult {
  digitalText: string;
  hasDigitalText: boolean;
  renderedImages: File[];
}

function detectPaperBoundingBox(
  data: Uint8ClampedArray,
  width: number,
  height: number
): { sx: number; sy: number; sw: number; sh: number } | null {
  // Scan coarse grid to locate bright white/cream invoice paper vs darker desk/keyboard
  const colBright = new Float32Array(width);
  const rowBright = new Float32Array(height);
  const step = 4;

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      // Paper looks warm/bright neutral (not dark keyboard, not hand skin tone)
      const isPaper = r > 135 && g > 130 && b > 115 && r - b < 55;
      if (isPaper) {
        colBright[x]++;
        rowBright[y]++;
      }
    }
  }

  const minColHits = (height / step) * 0.25;
  const minRowHits = (width / step) * 0.22;

  let minX = width;
  let maxX = 0;
  for (let x = 0; x < width; x += step) {
    if (colBright[x] >= minColHits) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }

  let minY = height;
  let maxY = 0;
  for (let y = 0; y < height; y += step) {
    if (rowBright[y] >= minRowHits) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  const sw = maxX - minX;
  const sh = maxY - minY;
  // Only crop if clear paper box detected and it leaves out significant background margins
  if (sw >= width * 0.3 && sh >= height * 0.35 && (sw < width * 0.9 || sh < height * 0.92)) {
    const padX = Math.round(width * 0.015);
    const padY = Math.round(height * 0.015);
    const sx = Math.max(0, minX - padX);
    const sy = Math.max(0, minY - padY);
    const finalW = Math.min(width - sx, sw + padX * 2);
    const finalH = Math.min(height - sy, sh + padY * 2);
    return { sx, sy, sw: finalW, sh: finalH };
  }
  return null;
}

export async function enhanceImageForScan(file: File, highContrastGray = false): Promise<File> {
  if (!file.type.startsWith('image/')) return file;

  return new Promise((resolve) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      try {
        URL.revokeObjectURL(objectUrl);
        const origW = img.naturalWidth || img.width;
        const origH = img.naturalHeight || img.height;

        // First draw raw image to detect white paper bounds cleanly
        const rawCanvas = document.createElement('canvas');
        rawCanvas.width = origW;
        rawCanvas.height = origH;
        const rawCtx = rawCanvas.getContext('2d');
        if (!rawCtx) return resolve(file);
        rawCtx.drawImage(img, 0, 0);

        const rawData = rawCtx.getImageData(0, 0, origW, origH).data;
        const paperBox = detectPaperBoundingBox(rawData, origW, origH) || {
          sx: 0,
          sy: 0,
          sw: origW,
          sh: origH
        };

        // Upscale cropped invoice to >= 2400px wide for dense 40-row tables (cap 3400px)
        let targetW = paperBox.sw;
        let targetH = paperBox.sh;
        const minTarget = highContrastGray ? 2600 : 2200;
        if (targetW < minTarget) {
          const scale = Math.min(3.2, minTarget / targetW);
          targetW = Math.round(targetW * scale);
          targetH = Math.round(targetH * scale);
        } else if (Math.max(targetW, targetH) > 3400) {
          const scale = 3400 / Math.max(targetW, targetH);
          targetW = Math.round(targetW * scale);
          targetH = Math.round(targetH * scale);
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(file);

        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(
          rawCanvas,
          paperBox.sx,
          paperBox.sy,
          paperBox.sw,
          paperBox.sh,
          0,
          0,
          targetW,
          targetH
        );

        if (highContrastGray) {
          const imageData = ctx.getImageData(0, 0, targetW, targetH);
          const data = imageData.data;
          const contrast = 1.65;
          for (let i = 0; i < data.length; i += 4) {
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];

            // Strip red pen checkmarks/slashes completely (turn red ink pixels pure white!)
            if (r > 95 && r - Math.max(g, b) > 22) {
              data[i] = 255;
              data[i + 1] = 255;
              data[i + 2] = 255;
              continue;
            }

            // Use slightly red-weighted luminance so faint red residue disappears further
            const lum = 0.45 * r + 0.35 * g + 0.2 * b;
            let adj = (lum - 132) * contrast + 132;
            adj = adj < 0 ? 0 : adj > 255 ? 255 : adj;
            data[i] = adj;
            data[i + 1] = adj;
            data[i + 2] = adj;
          }
          ctx.putImageData(imageData, 0, 0);
        }

        canvas.toBlob(
          (blob) => {
            if (!blob) return resolve(file);
            resolve(new File([blob], file.name.replace(/\.\w+$/, '.jpg'), { type: 'image/jpeg' }));
          },
          'image/jpeg',
          0.93
        );
      } catch {
        resolve(file);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };

    img.src = objectUrl;
  });
}

export async function extractFromPdfFile(file: File): Promise<PdfExtractionResult> {
  const pdfjsLib = await import('pdfjs-dist');
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url
  ).toString();

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const maxPages = Math.min(pdf.numPages, 6);

  const pageTextLines: string[] = [];
  const renderedImages: File[] = [];

  for (let p = 1; p <= maxPages; p++) {
    const page = await pdf.getPage(p);
    const textContent = await page.getTextContent();
    const spans = (textContent.items as any[])
      .filter((it) => typeof it.str === 'string' && it.str.trim().length > 0 && Array.isArray(it.transform))
      .map((it) => ({
        text: it.str.trim(),
        x: it.transform[4] as number,
        y: it.transform[5] as number,
        w: Number(it.width) || 0
      }));

    spans.sort((a, b) => b.y - a.y || a.x - b.x);

    const rows: typeof spans[] = [];
    for (const span of spans) {
      const existingRow = rows.find((r) => Math.abs(r[0].y - span.y) <= 4.5);
      if (existingRow) {
        existingRow.push(span);
      } else {
        rows.push([span]);
      }
    }

    for (const row of rows) {
      row.sort((a, b) => a.x - b.x);
      let line = '';
      let prevEndX = -999;
      for (const cell of row) {
        if (prevEndX > -900) {
          const gap = cell.x - prevEndX;
          line += gap > 14 ? ' | ' : ' ';
        }
        line += cell.text;
        prevEndX = cell.x + cell.w;
      }
      if (line.trim()) pageTextLines.push(line.trim());
    }

    if (p <= 4) {
      try {
        const viewport = page.getViewport({ scale: 2.0 });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          await page.render({ canvasContext: ctx, viewport, canvas } as any).promise;
          const imgFile = await new Promise<File | null>((res) =>
            canvas.toBlob(
              (blob) =>
                res(blob ? new File([blob], `${file.name}-page-${p}.png`, { type: 'image/png' }) : null),
              'image/png'
            )
          );
          if (imgFile) renderedImages.push(imgFile);
        }
      } catch {
        // Ignore single-page render issue
      }
    }
  }

  const digitalText = pageTextLines.join('\n');
  const nonWsCount = digitalText.replace(/\s+/g, '').length;
  const hasDigitalText = nonWsCount >= 100 && pageTextLines.length >= 4;

  return {
    digitalText,
    hasDigitalText,
    renderedImages
  };
}

function reconstructRowsFromTsv(tsv?: string): string {
  if (!tsv) return '';
  const lines = tsv.split(/\r?\n/).slice(1);
  const words: { top: number; left: number; width: number; height: number; text: string }[] = [];

  for (const raw of lines) {
    const cols = raw.split('\t');
    if (cols.length < 12) continue;
    const level = Number(cols[0]);
    const conf = Number(cols[10]);
    const txt = (cols[11] || '').trim();
    if (level !== 5 || !txt || conf < 15) continue;
    words.push({
      top: Number(cols[7]),
      left: Number(cols[6]),
      width: Number(cols[8]),
      height: Math.max(8, Number(cols[9]) || 16),
      text: txt
    });
  }

  if (words.length === 0) return '';

  // Compute median word height so tight 40-row invoices never merge adjacent rows
  const sortedHeights = words.map((w) => w.height).sort((a, b) => a - b);
  const medianH = sortedHeights[Math.floor(sortedHeights.length / 2)] || 18;
  const rowTol = Math.max(5, Math.min(14, Math.round(medianH * 0.48)));

  words.sort((a, b) => a.top - b.top || a.left - b.left);

  const rows: { avgTop: number; items: typeof words }[] = [];
  for (const w of words) {
    const targetRow = rows.find((r) => Math.abs(r.avgTop - w.top) <= rowTol);
    if (targetRow) {
      targetRow.items.push(w);
      targetRow.avgTop =
        targetRow.items.reduce((sum, it) => sum + it.top, 0) / targetRow.items.length;
    } else {
      rows.push({ avgTop: w.top, items: [w] });
    }
  }

  return rows
    .map((row) => {
      row.items.sort((a, b) => a.left - b.left);
      let line = '';
      let prevRight = -999;
      for (const w of row.items) {
        if (prevRight > -900) {
          const gap = w.left - prevRight;
          line += gap > Math.max(18, medianH * 1.1) ? ' | ' : ' ';
        }
        line += w.text;
        prevRight = w.left + w.width;
      }
      return line.trim();
    })
    .filter(Boolean)
    .join('\n');
}

export async function runEnhancedTesseractOcr(
  files: File[],
  onProgress?: (pct: number) => void
): Promise<string> {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng', 1, {
    logger: (m: any) => {
      if (m.status === 'recognizing text' && typeof m.progress === 'number' && onProgress) {
        onProgress(Math.round(m.progress * 100));
      }
    }
  });

  await worker.setParameters({
    tessedit_pageseg_mode: '6' as any,
    preserve_interword_spaces: '1'
  });

  const allPagesText: string[] = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const enhanced = await enhanceImageForScan(files[i], true);
      const res: any = await worker.recognize(enhanced, {}, { tsv: true, text: true });
      const tableText = reconstructRowsFromTsv(res?.data?.tsv);
      allPagesText.push(tableText || res?.data?.text || '');
    }
  } finally {
    await worker.terminate();
  }

  return allPagesText.join('\n');
}
