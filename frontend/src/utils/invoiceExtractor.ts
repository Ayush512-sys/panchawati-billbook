export interface PdfExtractionResult {
  digitalText: string;
  hasDigitalText: boolean;
  renderedImages: File[];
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

        // Upscale small mobile shots to at least 1800px wide for crisp OCR; cap at 2400px
        let targetW = origW;
        let targetH = origH;
        if (origW < 1800) {
          const scale = Math.min(2.2, 1800 / origW);
          targetW = Math.round(origW * scale);
          targetH = Math.round(origH * scale);
        } else if (Math.max(origW, origH) > 2400) {
          const scale = 2400 / Math.max(origW, origH);
          targetW = Math.round(origW * scale);
          targetH = Math.round(origH * scale);
        }

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(file);

        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        if (highContrastGray) {
          const imageData = ctx.getImageData(0, 0, targetW, targetH);
          const data = imageData.data;
          const contrast = 1.45;
          for (let i = 0; i < data.length; i += 4) {
            const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            let adj = (lum - 128) * contrast + 128;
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
          0.92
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

    // Sort top-to-bottom (higher Y first in PDF coordinates)
    spans.sort((a, b) => b.y - a.y || a.x - b.x);

    // Cluster spans into horizontal rows within 4.5pt vertical tolerance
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

    // Render page image at crisp 2.0 scale for Vision AI / scanned-PDF fallback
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
        // Ignore single-page canvas render error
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
  const words: { lineKey: string; top: number; left: number; width: number; text: string }[] = [];

  for (const raw of lines) {
    const cols = raw.split('\t');
    if (cols.length < 12) continue;
    const level = Number(cols[0]);
    const conf = Number(cols[10]);
    const txt = (cols[11] || '').trim();
    if (level !== 5 || !txt || conf < 20) continue;
    const top = Number(cols[7]);
    const left = Number(cols[6]);
    const width = Number(cols[8]);
    words.push({
      lineKey: `${cols[2]}-${cols[3]}-${cols[4]}`,
      top,
      left,
      width,
      text: txt
    });
  }

  if (words.length === 0) return '';
  words.sort((a, b) => a.top - b.top || a.left - b.left);

  // Cluster words into visual rows within 14px vertical tolerance
  const rows: (typeof words)[] = [];
  for (const w of words) {
    const targetRow = rows.find((r) => Math.abs(r[0].top - w.top) <= 14);
    if (targetRow) targetRow.push(w);
    else rows.push([w]);
  }

  return rows
    .map((row) => {
      row.sort((a, b) => a.left - b.left);
      let line = '';
      let prevRight = -999;
      for (const w of row) {
        if (prevRight > -900) {
          const gap = w.left - prevRight;
          line += gap > 26 ? ' | ' : ' ';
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
