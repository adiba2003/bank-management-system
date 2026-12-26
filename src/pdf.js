'use strict';

const config = require('./config');

function escapePdfText(value) {
  return String(value ?? '')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function fmtBdt(amount) {
  const n = Number(amount || 0);
  return `BDT ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function truncate(text, maxLen) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 3)) + '...';
}

function buildStatementPdf({ account, owner, statementPeriod, summary, transactions }) {
  const pageWidth = 595.28; // A4 portrait
  const pageHeight = 841.89;
  const margin = 40;
  const contentWidth = pageWidth - margin * 2;
  const rowsPerFirstPage = 24;
  const rowsPerNextPage = 32;

  const pages = [];
  if (transactions.length === 0) {
    pages.push([]);
  } else {
    pages.push(transactions.slice(0, rowsPerFirstPage));
    let offset = rowsPerFirstPage;
    while (offset < transactions.length) {
      pages.push(transactions.slice(offset, offset + rowsPerNextPage));
      offset += rowsPerNextPage;
    }
  }

  const pageStreams = pages.map((rows, pageIndex) => {
    const ops = [];
    const text = (x, y, size, font, colorRgb, content) => {
      ops.push(`${colorRgb} rg BT /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfText(content)}) Tj ET`);
    };
    const rect = (x, y, w, h, fillRgb) => {
      ops.push(`${fillRgb} rg ${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re f`);
    };
    const strokeLine = (x1, y1, x2, y2, strokeRgb, width = 0.6) => {
      ops.push(`${strokeRgb} RG ${width} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
    };

    const isFirst = pageIndex === 0;
    // Top Brand Header
    rect(0, pageHeight - 76, pageWidth, 76, '0.06 0.24 0.24');
    text(margin, pageHeight - 36, 17, 'F2', '1 1 1', config.BANK_NAME);
    text(margin, pageHeight - 54, 8.5, 'F1', '0.78 0.90 0.89', `${config.BANK_BRANCH}  |  Routing: ${config.BANK_ROUTING}  |  SWIFT: ${config.BANK_SWIFT}`);
    text(pageWidth - margin - 135, pageHeight - 34, 10, 'F2', '0.88 0.96 0.95', 'ACCOUNT STATEMENT');
    text(pageWidth - margin - 135, pageHeight - 50, 8, 'F1', '0.78 0.90 0.89', `Generated: ${new Date().toISOString().slice(0, 10)}`);

    let cursorY = pageHeight - 104;

    if (isFirst) {
      // Account Holder & Statement Info Card
      rect(margin, cursorY - 62, contentWidth, 70, '0.96 0.97 0.98');
      strokeLine(margin, cursorY + 8, margin + contentWidth, cursorY + 8, '0.85 0.88 0.91', 0.8);
      strokeLine(margin, cursorY - 62, margin + contentWidth, cursorY - 62, '0.85 0.88 0.91', 0.8);

      text(margin + 12, cursorY - 8, 8, 'F2', '0.35 0.42 0.49', 'ACCOUNT HOLDER');
      text(margin + 12, cursorY - 22, 10.5, 'F2', '0.08 0.13 0.18', truncate(owner.full_name, 34));
      text(margin + 12, cursorY - 36, 8.5, 'F1', '0.30 0.36 0.43', truncate(owner.email, 40));
      text(margin + 12, cursorY - 49, 8.5, 'F1', '0.30 0.36 0.43', truncate(owner.address || 'Dhaka, Bangladesh', 42));

      const rightX = margin + 275;
      text(rightX, cursorY - 8, 8, 'F2', '0.35 0.42 0.49', 'ACCOUNT DETAILS');
      text(rightX, cursorY - 22, 9.5, 'F2', '0.08 0.13 0.18', `No: ${account.account_number} (${account.account_type})`);
      text(rightX, cursorY - 36, 8.5, 'F1', '0.30 0.36 0.43', `Status: ${account.status.toUpperCase()}  |  Rate: ${account.interest_rate}% p.a.`);
      text(rightX, cursorY - 49, 8.5, 'F1', '0.30 0.36 0.43', `Period: ${statementPeriod}`);

      cursorY -= 84;

      // Summary Row (4 boxes)
      const boxGap = 10;
      const boxW = (contentWidth - boxGap * 3) / 4;
      const boxes = [
        { label: 'OPENING BALANCE', value: fmtBdt(summary.opening_balance), rgb: '0.08 0.13 0.18' },
        { label: 'TOTAL CREDITS', value: fmtBdt(summary.total_credits), rgb: '0.05 0.46 0.31' },
        { label: 'TOTAL DEBITS', value: fmtBdt(summary.total_debits), rgb: '0.70 0.15 0.15' },
        { label: 'CLOSING BALANCE', value: fmtBdt(summary.closing_balance), rgb: '0.06 0.24 0.24' },
      ];
      boxes.forEach((box, idx) => {
        const bx = margin + idx * (boxW + boxGap);
        rect(bx, cursorY - 36, boxW, 44, '0.98 0.99 1.00');
        strokeLine(bx, cursorY + 8, bx + boxW, cursorY + 8, '0.84 0.88 0.91', 0.7);
        strokeLine(bx, cursorY - 36, bx + boxW, cursorY - 36, '0.84 0.88 0.91', 0.7);
        strokeLine(bx, cursorY - 36, bx, cursorY + 8, '0.84 0.88 0.91', 0.7);
        strokeLine(bx + boxW, cursorY - 36, bx + boxW, cursorY + 8, '0.84 0.88 0.91', 0.7);
        text(bx + 8, cursorY - 6, 6.8, 'F2', '0.40 0.47 0.54', box.label);
        text(bx + 8, cursorY - 24, 8.6, 'F2', box.rgb, box.value);
      });
      cursorY -= 58;
    }

    // Table Header
    const colX = {
      date: margin + 6,
      ref: margin + 68,
      desc: margin + 150,
      type: margin + 305,
      amount: margin + 372,
      balance: margin + 448,
    };

    rect(margin, cursorY - 14, contentWidth, 22, '0.09 0.30 0.29');
    text(colX.date, cursorY - 6, 7.3, 'F2', '1 1 1', 'DATE');
    text(colX.ref, cursorY - 6, 7.3, 'F2', '1 1 1', 'REFERENCE');
    text(colX.desc, cursorY - 6, 7.3, 'F2', '1 1 1', 'DESCRIPTION');
    text(colX.type, cursorY - 6, 7.3, 'F2', '1 1 1', 'TYPE');
    text(colX.amount, cursorY - 6, 7.3, 'F2', '1 1 1', 'AMOUNT');
    text(colX.balance, cursorY - 6, 7.3, 'F2', '1 1 1', 'BALANCE');
    cursorY -= 20;

    if (rows.length === 0) {
      text(margin + 12, cursorY - 18, 9, 'F1', '0.40 0.45 0.50', 'No transactions found for the selected statement period.');
    } else {
      rows.forEach((tx, idx) => {
        if (idx % 2 === 1) {
          rect(margin, cursorY - 13, contentWidth, 18, '0.96 0.97 0.98');
        }
        const dateStr = String(tx.created_at || '').slice(0, 10);
        const sign = tx.direction === 'CREDIT' ? '+' : '-';
        const amountColor = tx.direction === 'CREDIT' ? '0.05 0.46 0.31' : '0.70 0.15 0.15';
        const amtText = `${sign}${Number(tx.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const balText = Number(tx.balance_after).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

        text(colX.date, cursorY - 7, 7.4, 'F1', '0.20 0.25 0.30', dateStr);
        text(colX.ref, cursorY - 7, 7.0, 'F1', '0.30 0.36 0.42', truncate(tx.reference_no, 16));
        text(colX.desc, cursorY - 7, 7.2, 'F1', '0.15 0.20 0.25', truncate(tx.description || tx.type, 32));
        text(colX.type, cursorY - 7, 6.8, 'F1', '0.35 0.40 0.46', truncate(tx.type, 13));
        text(colX.amount, cursorY - 7, 7.3, 'F2', amountColor, truncate(amtText, 14));
        text(colX.balance, cursorY - 7, 7.3, 'F1', '0.10 0.15 0.20', truncate(balText, 14));
        cursorY -= 18;
      });
    }

    // Bottom Divider & Footer
    strokeLine(margin, 44, margin + contentWidth, 44, '0.82 0.86 0.89', 0.6);
    text(margin, 30, 7.5, 'F1', '0.45 0.50 0.55', `This is a computer-generated bank statement from ${config.BANK_NAME} and requires no physical signature.`);
    text(pageWidth - margin - 62, 30, 7.5, 'F2', '0.30 0.36 0.42', `Page ${pageIndex + 1} of ${pages.length}`);

    return ops.join('\n');
  });

  // Assemble PDF 1.4 objects
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogObjId = addObj(''); // placeholder 1
  const pagesObjId = addObj('');   // placeholder 2
  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  const pageIds = [];
  for (const stream of pageStreams) {
    const streamBytes = Buffer.byteLength(stream, 'utf8');
    const contentId = addObj(`<< /Length ${streamBytes} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesObjId} 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] ` +
      `/Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> ` +
      `/Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogObjId - 1] = `<< /Type /Catalog /Pages ${pagesObjId} 0 R >>`;
  objects[pagesObjId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const parts = ['%PDF-1.4\n'];
  const offsets = [0];
  let bytePos = Buffer.byteLength(parts[0], 'utf8');

  objects.forEach((obj, i) => {
    offsets.push(bytePos);
    const entry = `${i + 1} 0 obj\n${obj}\nendobj\n`;
    parts.push(entry);
    bytePos += Buffer.byteLength(entry, 'utf8');
  });

  const xrefOffset = bytePos;
  parts.push(`xref\n0 ${objects.length + 1}\n`);
  parts.push('0000000000 65535 f \n');
  for (let i = 1; i <= objects.length; i++) {
    parts.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogObjId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.from(parts.join(''), 'utf8');
}

module.exports = { buildStatementPdf };
