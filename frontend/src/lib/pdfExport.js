// Renders a DOM element to a plain A4 PDF and downloads it.
//
// Why not window.print(): on Android Chrome "Save as PDF" hands the file to the
// system print spooler, and some viewers (WPS Office) reject those files. This
// path builds the PDF in the page and downloads it directly as a Blob.
//
// html2canvas-pro is used instead of html2canvas because Tailwind v4 emits
// oklch() colours, which html2canvas cannot parse. Each page slice is
// rasterised into JPEG (no alpha channel, no embedded fonts), producing a
// simple PDF that any viewer accepts. Both libraries are imported lazily so
// the main bundle is unaffected.
const MARGIN_MM = 14;
const SCALE = 2;

export async function createPdfFromElement(el) {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([
    import('html2canvas-pro'),
    import('jspdf'),
  ]);

  if (document.fonts?.ready) await document.fonts.ready;
  // Two frames so a just-mounted (off-screen) container finishes layout/paint.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

  const widthPx = el.scrollWidth;
  const heightPx = el.scrollHeight;
  if (!widthPx || !heightPx) throw new Error('Nothing to export.');

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const contentW = pageW - MARGIN_MM * 2;
  const contentH = pageH - MARGIN_MM * 2;

  // Capture one page-height slice at a time so very long rosters never exceed
  // the browser's canvas size limit (a single full-height canvas fails past
  // roughly 480 rows). Each slice keeps the same 14mm page margins.
  const pxPerMm = widthPx / contentW;
  const slicePx = Math.max(1, Math.floor(contentH * pxPerMm));

  for (let offset = 0, page = 0; offset < heightPx; offset += slicePx, page += 1) {
    const sliceH = Math.min(slicePx, heightPx - offset);
    const canvas = await html2canvas(el, {
      scale: SCALE,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
      y: offset,
      height: sliceH,
    });

    if (page > 0) pdf.addPage();
    const imgH = (sliceH * contentW) / widthPx;
    pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', MARGIN_MM, MARGIN_MM, contentW, imgH, undefined, 'FAST');
  }

  return pdf;
}

export async function downloadPdfFromElement(el, filename) {
  const pdf = await createPdfFromElement(el);
  pdf.save(filename);
}
