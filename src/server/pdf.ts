import { resolve } from 'node:path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { CERTIFICATE_NOTICE, DOCUMENT_NOTICE, REPORT_NOTICE, labels, type ReportSnapshot } from '../shared/domain.js';

export type DocumentKind = 'report' | 'certificate_a4' | 'certificate_label';
const mm = (value: number) => value * 72 / 25.4;
const ink = '#153a46';
const teal = '#08766f';
const muted = '#657780';
const brandMark = resolve('assets/brand/logo-symbol.png');

export async function renderDocument(kind: DocumentKind, snapshot: ReportSnapshot, certificateCode: string, verifyUrl: string, contentHash: string) {
  const isLabel = kind === 'certificate_label';
  const isReport = kind === 'report';
  const qr = await QRCode.toBuffer(verifyUrl, { width: 384, margin: 4, errorCorrectionLevel: 'M' });
  const margin = isLabel ? mm(7) : mm(16);
  const pdf = new PDFDocument({
    size: isLabel ? [mm(100), mm(150)] : 'A4', margin, bufferPages: true,
    info: { Title: isReport ? '餐饮油烟清洗验收报告（演示）' : '餐饮油烟清洗记录证明（演示）', Author: '鉴可查 · 餐饮油烟清洗履约与证据服务平台（演示）' },
  });
  const chunks: Buffer[] = [];
  const output = new Promise<Buffer>((resolveOutput, reject) => {
    pdf.on('data', (chunk: Buffer) => chunks.push(chunk));
    pdf.once('end', () => resolveOutput(Buffer.concat(chunks)));
    pdf.once('error', reject);
  });
  pdf.font(resolve('assets/fonts/NotoSansSC.ttf'));
  const width = pdf.page.width - margin * 2;
  const line = (text: string, size = 11, color = ink) => {
    pdf.fillColor(color).fontSize(size).text(text, margin, pdf.y, { width, lineGap: isLabel ? 1 : 4 });
  };
  const section = (text: string) => { pdf.moveDown(0.65); line(text, 13, teal); };
  if (isLabel) {
    const fit = (text: string, maxWidth: number, size: number) => {
      pdf.fontSize(size);
      const characters = Array.from(text);
      if (pdf.widthOfString(text) <= maxWidth) return text;
      let low = 0;
      let high = characters.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (pdf.widthOfString(characters.slice(0, middle).join('') + '…') <= maxWidth) low = middle;
        else high = middle - 1;
      }
      return characters.slice(0, low).join('') + '…';
    };
    const labelText = (text: string, x: number, y: number, maxWidth: number, size: number, color = ink) => {
      pdf.fillColor(color).fontSize(size).text(fit(text, maxWidth, size), x, y, { width: maxWidth, lineBreak: false });
    };
    const labelWidth = pdf.page.width - margin * 2;
    const reportNumber = certificateCode + ' / V' + snapshot.version;
    const status = labels[snapshot.result] ?? snapshot.result;
    const signature = labels[snapshot.signatureState] ?? snapshot.signatureState;
    pdf.rect(margin, margin, labelWidth, 23).fill(teal);
    pdf.image(brandMark, margin + 3, margin + 2.5, { width: 18, height: 18 });
    labelText('鉴可查', margin + 24, margin + 5, 38, 8, '#ffffff');
    labelText(DOCUMENT_NOTICE, margin + 65, margin + 6, labelWidth - 73, 7.2, '#ffffff');
    labelText('餐饮油烟清洗记录证明', margin, 53, labelWidth, 15, ink);
    labelText(reportNumber, margin, 75, labelWidth, 8.5, muted);
    labelText('验收结果　' + status, margin, 99, labelWidth, 12, snapshot.result === 'pass' ? teal : '#a34622');
    labelText('点位　' + snapshot.site, margin, 123, labelWidth, 8.5);
    labelText('清洗单位　' + snapshot.company, margin, 145, labelWidth, 8.1);
    labelText('业务日期　' + snapshot.businessDate + '　｜　签署　' + signature, margin, 167, labelWidth, 8.1);
    labelText('标准编号　' + snapshot.standard, margin, 189, labelWidth, 8.2, muted);
    labelText('验收记录　' + snapshot.reason, margin, 219, labelWidth, 8.1);
    if (snapshot.deadline) labelText('复洗期限　' + snapshot.deadline, margin, 239, labelWidth, 8.1, muted);
    labelText('关联报告　' + snapshot.number + ' / V' + snapshot.version, margin, 263, labelWidth, 7.8, muted);
    labelText('张贴位置　厨房入口演示张贴位（待回传）', margin, 282, labelWidth, 7.8, muted);
    const qrSize = mm(22);
    const qrY = 300;
    pdf.image(qr, margin, qrY, { width: qrSize, height: qrSize });
    labelText('扫描查验\n演示版本\n需场次口令', margin + qrSize + 10, qrY + 12, labelWidth - qrSize - 10, 8, muted);
    pdf.fillColor(muted).fontSize(6.3).text(CERTIFICATE_NOTICE, margin, 369, { width: labelWidth, lineGap: 0 });
    pdf.moveTo(margin, 389).lineTo(margin + labelWidth, 389).strokeColor('#c3d6d5').stroke();
    labelText(DOCUMENT_NOTICE + '  |  ' + snapshot.standard + '  |  ' + certificateCode + '  |  1/1', margin, 394, labelWidth, 5.8, muted);
    pdf.end();
    return output;
  }
  const reportNumber = snapshot.number + ' / V' + snapshot.version;
  const status = labels[snapshot.result] ?? snapshot.result;
  const signature = labels[snapshot.signatureState] ?? snapshot.signatureState;
  const generated = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Shanghai' }).format(new Date(snapshot.generatedAt));
  const sourceLabel = (source: string) => source === 'native_capture' ? '现场上传' : ['seeded', 'demo_fixture', '示意图片／演示预置'].includes(source) ? '演示预置' : source;
  const phaseLabel = (phase: string) => ({ before: '清洗前', process: '作业中', after: '清洗后', reinspection: '补验' }[phase] ?? phase);

  pdf.rect(margin, pdf.y, width, isLabel ? 22 : 28).fill(teal);
  if (!isLabel) {
    pdf.image(brandMark, margin + 5, margin + 5, { width: 18, height: 18 });
    pdf.fontSize(10).fillColor('#ffffff').text('鉴可查', margin + 28, margin + 8, { lineBreak: false });
    pdf.fontSize(11).fillColor('#ffffff').text(DOCUMENT_NOTICE, margin + 82, margin + 7, { lineBreak: false, width: width - 88 });
  } else {
    pdf.fontSize(9).fillColor('#ffffff').text(DOCUMENT_NOTICE, margin + 9, margin + 5, { lineBreak: false });
  }
  pdf.y = margin + (isLabel ? 31 : 43);
  line(isReport ? '餐饮油烟清洗验收报告' : '餐饮油烟清洗记录证明', isLabel ? 16 : 23);
  line(isReport ? reportNumber : certificateCode + ' / V' + snapshot.version, isLabel ? 8 : 10, muted);
  pdf.moveDown(0.8);
  line('验收结果　' + status, isLabel ? 13 : 17, snapshot.result === 'pass' ? teal : '#a34622');
  line('点位　' + snapshot.site, isLabel ? 9 : 11);
  if (!isLabel) line('地址　' + snapshot.address);
  line('清洗单位　' + snapshot.company, isLabel ? 9 : 11);
  line('业务日期　' + snapshot.businessDate + '　｜　签署　' + signature, isLabel ? 8.5 : 11);
  line('标准编号　' + snapshot.standard, isLabel ? 8.5 : 10, muted);
  if (!isLabel) {
    line('演示规则　' + snapshot.ruleVersion + '（设计资料预置参数）', 10, muted);
    line('快照时间　' + generated + '（北京时间）', 10, muted);
  }
  if (isReport) section('验收记录与后续安排');
  pdf.moveDown(0.35);
  line(snapshot.reason, isLabel ? 8.5 : 11);
  if (snapshot.deadline) line('复洗期限　' + snapshot.deadline, isLabel ? 8.5 : 11);
  if (isReport) {
    const fieldwork = snapshot.fieldwork;
    section('现场履约记录');
    if (fieldwork?.safetyChecklist) {
      const safety = fieldwork.safetyChecklist;
      line('开工安全　交底人 ' + String(safety.briefedBy ?? '') + '，安全员 ' + String(safety.safetyOfficer ?? '') + '，现场负责人 ' + String(safety.siteSupervisor ?? ''));
      line('安全确认　警示标识、可燃物清理、燃气电源隔离、消防系统确认、明火检查均已记录', 10, muted);
    } else line('开工安全　未形成现场安全清单', 10, muted);
    for (const row of fieldwork?.measurements ?? []) {
      line('测厚　' + row.point_name + '　' + row.thickness_mm + ' mm　记录人 ' + row.recorded_by + (row.details.triggered ? '　已达到触发阈值' : ''), 10);
    }
    for (const row of fieldwork?.workRecords ?? []) {
      line('作业　' + row.name + '　' + row.methods.join('、') + '　作业员 ' + row.operator_name, 10);
    }
    for (const row of fieldwork?.acceptanceChecks ?? []) {
      line('验收　' + row.name + ' / ' + row.kind + '　' + (labels[row.result] ?? row.result) + '　' + (row.state === 'tested' ? '已检测' : '待补验'), 10);
    }
    for (const row of fieldwork?.hazards ?? []) {
      line('隐患　' + row.code + '　' + row.description + '　' + (labels[row.state] ?? row.state), 10);
    }
    if (fieldwork?.restoration) line('恢复　确认人 ' + fieldwork.restoration.confirmed_by + '　确认时间 ' + fieldwork.restoration.confirmed_at, 10);
    section('签署记录');
    for (const signatureRow of snapshot.signatures ?? []) {
      const details = signatureRow.state === 'refused' ? '拒签' + (signatureRow.reason ? '，原因：' + signatureRow.reason : '') : '已签署';
      line((signatureRow.party === 'contractor' ? '清洗方　' : '委托方　') + signatureRow.name + '　' + details + '　' + signatureRow.signedAt, 10);
    }
    if (!snapshot.signatures?.length) line('签署记录　待签署');
    line('留存　清洗方与委托方各一份　｜　签署状态以现场记录为准', 10, muted);
    section('查验与声明');
    line('内容摘要　' + contentHash.slice(0, 12) + '　｜　影像索引 ' + snapshot.media.length + ' 条', 10);
    line(REPORT_NOTICE, 10, muted);
  } else {
    line('关联报告　' + reportNumber, isLabel ? 8 : 10, muted);
    line('张贴位置　厨房入口演示张贴位（待回传）', isLabel ? 8 : 10, muted);
    pdf.moveDown(0.4);
    line(CERTIFICATE_NOTICE, isLabel ? 8.5 : 10, muted);
  }
  const qrSize = mm(isLabel ? 28 : 30);
  if (pdf.y + qrSize + 15 > pdf.page.height - margin) pdf.addPage();
  pdf.y += 8;
  pdf.image(qr, margin, pdf.y, { width: qrSize });
  pdf.fillColor(muted).fontSize(isLabel ? 8 : 10).text('扫描查看演示版本\n需演示场次口令', margin + qrSize + 9, pdf.y + 10, { width: width - qrSize - 9 });

  if (isReport && snapshot.media.length) {
    function indexHeader() {
      pdf.addPage();
      line('影像索引', 20, teal);
      line(reportNumber + '　｜　部位 / 机位 / 阶段 / 来源 / 摘要', 10, muted);
      pdf.moveDown(0.55);
    }
    indexHeader();
    for (const row of snapshot.media) {
      const identity = row.id + ' · ' + row.component + ' / ' + row.position + ' · ' + phaseLabel(row.phase) + ' · ' + sourceLabel(row.source);
      pdf.fontSize(9);
      const rowHeight = pdf.heightOfString(identity, { width }) + 24;
      if (pdf.y + rowHeight > pdf.page.height - margin - 22) indexHeader();
      line(identity, 9);
      line('SHA-256  ' + row.hash, 8, muted);
      pdf.moveDown(0.35);
    }
  }
  const pages = pdf.bufferedPageRange();
  for (let index = 0; index < pages.count; index++) {
    pdf.switchToPage(index);
    // Permit footer text inside the reserved bottom margin without creating pages.
    const bottomMargin = pdf.page.margins.bottom;
    pdf.page.margins.bottom = 0;
    const footer = pdf.page.height - margin + 8;
    pdf.moveTo(margin, footer - 4).lineTo(margin + width, footer - 4).strokeColor('#c3d6d5').stroke();
    pdf.fillColor(muted).fontSize(7).text(DOCUMENT_NOTICE + '  |  ' + reportNumber + '  |  ' + (index + 1) + '/' + pages.count, margin, footer, { width, lineBreak: false });
    pdf.fontSize(6.5).text('生成时间 ' + generated + '（北京时间）  |  ' + snapshot.standard, margin, footer + 11, { width, lineBreak: false });
    pdf.page.margins.bottom = bottomMargin;
  }
  pdf.end();
  return output;
}
