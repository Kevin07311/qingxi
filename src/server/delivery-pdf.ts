import { resolve } from 'node:path';
import PDFDocument from 'pdfkit';
import { DOCUMENT_NOTICE, REPORT_NOTICE } from '../shared/domain.js';

export async function renderRecord(title: string, code: string, rows: string[], images: Array<{ data: Buffer; label: string }> = []) {
  const pdf = new PDFDocument({ size: 'A4', margin: 46, bufferPages: true });
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((accept, reject) => {
    pdf.on('data', (chunk: Buffer) => chunks.push(chunk));
    pdf.on('end', () => accept(Buffer.concat(chunks)));
    pdf.on('error', reject);
  });
  pdf.registerFont('Chinese', resolve('assets/fonts/NotoSansSC.ttf')).font('Chinese');
  pdf.image(resolve('assets/brand/logo-symbol.png'), 46, 38, { width: 25, height: 25 });
  pdf.fillColor('#153a46').fontSize(12).text('鉴可查', 79, 44, { lineBreak: false });
  pdf.y = 77;
  pdf.fontSize(19).text(title);
  pdf.moveDown().fontSize(10).text(DOCUMENT_NOTICE).text(code);
  for (const row of rows) pdf.moveDown(0.5).fontSize(10).text(row, { width: 500 });
  for (const image of images) {
    if (pdf.y > 510) pdf.addPage();
    pdf.moveDown().fontSize(9).text(image.label);
    const top = pdf.y + 6;
    pdf.image(image.data, 46, top, { fit: [495, 220] });
    pdf.y = top + 225;
  }
  pdf.moveDown().fontSize(9).text(REPORT_NOTICE);
  const pages = pdf.bufferedPageRange();
  for (let page = 0; page < pages.count; page++) {
    pdf.switchToPage(page);
    const bottomMargin = pdf.page.margins.bottom;
    pdf.page.margins.bottom = 0;
    pdf.fontSize(7).fillColor('#455f69').text(DOCUMENT_NOTICE + '  ' + code + '  ' + (page + 1) + '/' + pages.count, 46, 808, { width: 500, lineBreak: false });
    pdf.page.margins.bottom = bottomMargin;
  }
  pdf.end();
  return result;
}
