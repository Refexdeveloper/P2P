import { PO_STYLES, PO_PDF_LAYOUT } from './poDocumentTemplate.styles.js';
import { parseAnnexureIi, annexureIiRowIsEmpty } from '../utils/annexureIi.js';
import { PO_TYPE_LABELS } from '../services/poLetterheadService.js';

export { PO_PDF_LAYOUT };

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function twoDigits(n) {
  if (n < 20) return ONES[n];
  return `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`.trim();
}

function threeDigits(n) {
  if (n < 100) return twoDigits(n);
  return `${ONES[Math.floor(n / 100)]} Hundred${n % 100 ? ` ${twoDigits(n % 100)}` : ''}`.trim();
}

function integerToWords(num) {
  if (!Number.isFinite(num) || num <= 0) return '';
  let n = Math.floor(num);
  const crore = Math.floor(n / 10000000);
  n %= 10000000;
  const lakh = Math.floor(n / 100000);
  n %= 100000;
  const thousand = Math.floor(n / 1000);
  n %= 1000;
  const hundred = n;
  const parts = [];
  if (crore) parts.push(`${threeDigits(crore)} Crore`);
  if (lakh) parts.push(`${threeDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${threeDigits(thousand)} Thousand`);
  if (hundred) parts.push(threeDigits(hundred));
  return parts.join(' ');
}

export function numberToIndianWords(amount) {
  const cents = Math.round((Number(amount) || 0) * 100);
  if (!Number.isFinite(cents) || cents === 0) return 'Zero Rupees Only.';

  const rupees = Math.floor(Math.abs(cents) / 100);
  const paisa = Math.abs(cents) % 100;
  const rupeeWords = rupees > 0 ? integerToWords(rupees) : 'Zero';
  if (paisa === 0) return `${rupeeWords} Rupees Only.`;
  return `${rupeeWords} Rupees and ${integerToWords(paisa)} Paisa Only.`;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function fmtMoney(amount, currency = 'INR') {
  const code = ['EUR', 'USD', 'INR'].includes(String(currency || '').toUpperCase())
    ? String(currency).toUpperCase()
    : 'INR';
  let formatted;
  try {
    formatted = new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(amount || 0));
  } catch {
    formatted = Number(amount || 0).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }
  return String(formatted).replace(/\s/g, '\u00A0');
}

/** Qty: whole numbers without decimals; show decimals only when fractional. */
export function fmtQty(value) {
  if (value === null || value === undefined || value === '') return '';
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (Number.isInteger(n) || Math.abs(n - Math.round(n)) < 1e-9) {
    return String(Math.round(n));
  }
  // Keep meaningful decimals (trim trailing zeros from DB DECIMAL like 115.500)
  const fixed = n.toFixed(3).replace(/\.?0+$/, '');
  return fixed;
}

function amountCellHtml(amount, currency, extraClass = '') {
  return `<td class="right amount-cell ${extraClass}">${fmtMoney(amount, currency)}</td>`;
}

export function fmtDateDisplay(value) {
  if (!value) return '';
  const s = String(value).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return s;
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

function chunkRows(rows, size) {
  if (!rows.length) return [[]];
  const chunks = [];
  for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
  return chunks;
}

function looksLikeHtml(value) {
  return /<[a-z][\s\S]*>/i.test(String(value || '').trim());
}

function looksLikeImageSrc(value) {
  const v = String(value || '').trim();
  return /^data:image\//i.test(v) || /^https?:\/\//i.test(v) || /^\//.test(v);
}

function resolveBrandingValue(po = {}, camelKey, snakeKey) {
  return String(po[camelKey] || po[snakeKey] || '').trim();
}

function safeImgSrc(src) {
  // Preserve data URLs; only escape attribute-breaking characters
  return String(src || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function logoHtml(po = {}, opts = {}) {
  const cls = opts.running ? 'header header-custom doc-header running-header' : 'header header-custom doc-header';
  const headerLogo = resolveBrandingValue(po, 'headerLogo', 'header_logo');
  if (headerLogo) {
    if (looksLikeHtml(headerLogo)) {
      return `<div class="${cls}">${headerLogo}</div>`;
    }
    if (looksLikeImageSrc(headerLogo)) {
      return `<div class="header doc-header${opts.running ? ' running-header' : ''}"><img class="header-logo-img" src="${safeImgSrc(headerLogo)}" alt="Header Logo" /></div>`;
    }
    return `<div class="${cls}">${escapeHtml(headerLogo)}</div>`;
  }
  return `<div class="header doc-header${opts.running ? ' running-header' : ''}"><div class="logo"><span class="r1">r</span><span class="e1">e</span><span class="f">f</span><span class="e2">e</span><span class="x">x</span></div></div>`;
}

function footerHtml(po = {}, pageLabel = '', opts = {}) {
  const running = !!opts.running;
  const extra = running ? ' running-footer' : '';
  const footerLogo = resolveBrandingValue(po, 'footerLogo', 'footer_logo');
  const entity = resolveBrandingValue(po, 'entity', 'entity');
  // Section labels only on in-page footers (preview); running print footer stays clean
  const pageNum = !running && pageLabel ? `<div class="pdf-page-no">${escapeHtml(pageLabel)}</div>` : '';

  // Master footer set → show only master footer image/HTML (no entity brand text, no default footer)
  if (footerLogo) {
    if (looksLikeHtml(footerLogo)) {
      return `
  <div class="footer footer-custom doc-footer${extra}">
    <div class="footer-master-content">${footerLogo}</div>
    ${pageNum}
  </div>`;
    }
    if (looksLikeImageSrc(footerLogo)) {
      return `
  <div class="footer footer-custom doc-footer${extra}">
    <img class="footer-logo-img" src="${safeImgSrc(footerLogo)}" alt="Footer" />
    ${pageNum}
  </div>`;
    }
    return `
  <div class="footer footer-custom doc-footer${extra}">
    <div class="footer-master-content">${escapeHtml(footerLogo)}</div>
    ${pageNum}
  </div>`;
  }

  // Default footer only when Letterhead Master has no footer logo
  const brandName = entity || 'Refex Green Mobility Limited';
  return `
  <div class="footer doc-footer${extra}">
    <div class="brand">${escapeHtml(brandName)}</div>
    <div class="sub">(Wholly-Owned Subsidiary of Refex Industries Limited)</div>
    <hr>
    <div class="cin-bar">CIN:U74909TN2023PLC158849</div>
    <div class="reg offices">
      <div class="office-col">
        <strong>Registered Office:</strong> 2<sup>nd</sup> Floor, No.313, Refex Towers, Sterling Road, Valluvar Kottam High Road, Nungambakkam, Chennai, Tamil Nadu 600 034<br>
        P: 044 - 3504 0050 | E: info@refex.co.in | W: www.refex.co.in
      </div>
    </div>
    ${pageNum}
  </div>`;
}

function resolveDocChromeMeta(po = {}) {
  const isWorkOrder =
    String(po.purchaseType || '').toLowerCase().replace(/[\s-]+/g, '_') === 'work_order';
  return {
    isWorkOrder,
    docTitle: isWorkOrder ? 'WORK ORDER' : 'PURCHASE ORDER',
    docLabel: isWorkOrder ? 'Work Order' : 'Purchase Order',
    poNumber: escapeHtml(po.poNumber || '—'),
    poDate: escapeHtml(fmtDateDisplay(po.poDate || po.createdAt || new Date()) || '—'),
    entity: escapeHtml(
      resolveBrandingValue(po, 'entity', 'entity') || 'Refex Green Mobility Limited'
    ),
  };
}

/** Limit images inside letterhead HTML for the repeating page bands */
function constrainLogoHtml(html, maxImgHeightPx, opts = {}) {
  let out = String(html || '')
    // Letterhead HTML sometimes embeds its own <hr> / divider lines — remove them
    .replace(/<hr\b[^>]*>/gi, '')
    .replace(/border-(?:bottom|top)\s*:\s*[^;]+;?/gi, '')
    .replace(/<div[^>]*(?:height\s*:\s*[12]px|border-top\s*:)[^>]*>\s*<\/div>/gi, '')
    .replace(/<div[^>]*class=["'][^"']*(?:divider|line|rule|separator)[^"']*["'][^>]*>\s*<\/div>/gi, '');

  if (opts.enlargeFooter) {
    // Bump tiny letterhead footer fonts so the block reads larger on the PDF
    out = out
      .replace(/font-size\s*:\s*\d+(?:\.\d+)?px/gi, (m) => {
        const n = parseFloat(m.replace(/[^0-9.]/g, ''));
        const next = Number.isFinite(n) ? Math.min(Math.round(n * 1.35), 16) : 11;
        return `font-size:${next}px`;
      })
      .replace(/font-size\s*:\s*\d+(?:\.\d+)?pt/gi, (m) => {
        const n = parseFloat(m.replace(/[^0-9.]/g, ''));
        const next = Number.isFinite(n) ? Math.min(Math.round(n * 1.35), 12) : 9;
        return `font-size:${next}pt`;
      })
      .replace(/max-height\s*:\s*\d+px/gi, `max-height:${maxImgHeightPx}px`)
      .replace(/height\s*:\s*\d+px/gi, (m) => {
        const n = parseInt(m.replace(/\D/g, ''), 10);
        if (!Number.isFinite(n) || n > 120) return m;
        return `height:${Math.min(Math.round(n * 1.35), maxImgHeightPx)}px`;
      });
  }

  return out.replace(/<img\b([^>]*)>/gi, (_m, attrs) => {
    let a = String(attrs || '').replace(/\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, '');
    const align = opts.enlargeFooter ? 'margin:0 auto;' : 'margin-left:auto;';
    return `<img${a} style="max-height:${maxImgHeightPx}px;max-width:100%;height:auto;width:auto;object-fit:contain;display:block;${align}" />`;
  });
}

/** Header logo band — repeated via doc-shell <thead> on every page */
function buildRunningHeader(po = {}) {
  const headerLogo = resolveBrandingValue(po, 'headerLogo', 'header_logo');
  let inner = '';
  if (headerLogo) {
    if (looksLikeHtml(headerLogo)) {
      inner = sanitizeChromeHtml(headerLogo);
    } else if (looksLikeImageSrc(headerLogo)) {
      inner = `<img class="run-header-img" src="${safeImgSrc(headerLogo)}" alt="Header Logo" />`;
    } else {
      inner = `<div class="run-header-text">${escapeHtml(headerLogo)}</div>`;
    }
  } else {
    inner = `<div class="logo"><span class="r1">r</span><span class="e1">e</span><span class="f">f</span><span class="e2">e</span><span class="x">x</span></div>`;
  }
  return `
  <div class="pdf-run-header">
    <div class="pdf-run-header-inner">${inner}</div>
  </div>`;
}

function letterheadFooterInner(po = {}) {
  const footerLogo = resolveBrandingValue(po, 'footerLogo', 'footer_logo');
  const entity = resolveBrandingValue(po, 'entity', 'entity') || 'Refex Green Mobility Limited';
  if (footerLogo) {
    if (looksLikeHtml(footerLogo)) {
      // Force letterhead footer HTML to the same content width as the page body
      const html = sanitizeChromeHtml(footerLogo)
        .replace(/\swidth\s*=\s*("|')?\d+%?\1/gi, ' width="100%"')
        .replace(/(^|;)\s*width\s*:\s*[^;]+/gi, '$1width:100%')
        .replace(/(^|;)\s*max-width\s*:\s*[^;]+/gi, '$1max-width:100%')
        .replace(/(^|;)\s*margin-left\s*:\s*[^;]+/gi, '$1margin-left:0')
        .replace(/(^|;)\s*margin-right\s*:\s*[^;]+/gi, '$1margin-right:0');
      return `<div class="run-footer-html">${html}</div>`;
    }
    if (looksLikeImageSrc(footerLogo)) {
      return `<img class="run-footer-img" src="${safeImgSrc(footerLogo)}" alt="Footer Logo" />`;
    }
    return `<div class="run-footer-text">${escapeHtml(footerLogo)}</div>`;
  }
  return `<div class="run-footer-text">${escapeHtml(entity)}</div>`;
}

/** Footer logo band — used in HTML preview page-sheets */
function buildRunningFooter(po = {}, opts = {}) {
  const pageSlot = opts.withPageSlot ? `<div class="pdf-page-no pdf-page-no-ph"></div>` : '';
  return `
  <div class="pdf-run-footer">
    <div class="pdf-run-footer-inner">${letterheadFooterInner(po)}</div>
    ${pageSlot}
  </div>`;
}

function sanitizeChromeHtml(html) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/\{PAGENO\}(?:\s*[-–]\s*\{?nb\}?)?/gi, '')
    .replace(/\{nb\}/gi, '')
    .replace(/Page\s+\d+\s*(?:of|\/)\s*\d+/gi, '')
    .replace(/Page\s*[:.]?\s*\d+\s*$/gim, '')
    .replace(/<p[^>]*>\s*<\/p>/gi, '');
}

/**
 * Puppeteer chrome — letterhead header + footer on EVERY page.
 * Templates do not inherit page CSS; font-size MUST be set on the root
 * (Chromium defaults chrome headers/footers to ~6px).
 * Images must be data URIs (inlined in poPdfService) or they will not render.
 */
export function buildPoPdfChromeTemplates(po = {}) {
  const side = PO_PDF_LAYOUT.side;
  const root =
    'width:100%;box-sizing:border-box;font-family:Arial,Helvetica,sans-serif;' +
    'font-size:13px;line-height:1.4;color:#222;' +
    '-webkit-print-color-adjust:exact;print-color-adjust:exact;';

  const headerLogo = resolveBrandingValue(po, 'headerLogo', 'header_logo');
  let headerInner = '';
  if (headerLogo) {
    if (looksLikeImageSrc(headerLogo) && !looksLikeHtml(headerLogo)) {
      headerInner =
        `<div style="width:100%;text-align:right;">` +
        `<img src="${safeImgSrc(headerLogo)}" style="max-height:40px;max-width:220px;height:auto;width:auto;object-fit:contain;display:inline-block;" alt="Header" />` +
        `</div>`;
    } else if (looksLikeHtml(headerLogo)) {
      headerInner =
        `<div style="width:100%;font-size:13px;text-align:right;">${sanitizeChromeHtml(headerLogo)}</div>`;
    } else {
      headerInner =
        `<div style="width:100%;text-align:right;font-size:14px;font-weight:700;">${escapeHtml(headerLogo)}</div>`;
    }
  } else {
    headerInner =
      `<div style="width:100%;text-align:right;font-size:22px;font-weight:800;font-style:italic;letter-spacing:-1px;">` +
      `<span style="color:#2e3192;">r</span><span style="color:#27aae1;">e</span><span style="color:#39b54a;">f</span>` +
      `<span style="color:#8dc63f;">e</span><span style="color:#f7941d;">x</span></div>`;
  }

  const footerInner = letterheadFooterInner(po);

  const headerTemplate =
    `<div style="${root}height:20mm;max-height:20mm;overflow:hidden;padding:2mm ${side} 0 ${side};box-sizing:border-box;">${headerInner}</div>`;

  const footerTemplate =
    `<div style="${root}height:68mm;max-height:68mm;overflow:hidden;padding:1mm ${side} 2mm ${side};text-align:center;box-sizing:border-box;">` +
    `<div style="width:122%;margin-left:-11%;transform:scale(0.82);transform-origin:top center;font-size:9px;line-height:1.2;text-align:center;">${footerInner}</div>` +
    `</div>`;

  return { headerTemplate, footerTemplate };
}

function numberPreviewPages(html) {
  const total = (String(html).match(/\bpage-sheet\b/g) || []).length;
  if (!total) return html;
  let n = 0;
  return String(html).replace(/<div class="pdf-page-no pdf-page-no-ph"><\/div>/g, () => {
    n += 1;
    return `<div class="pdf-page-no">Page ${n} of ${total}</div>`;
  });
}

function wrapSheet(inner, extraClass, po, forPdf) {
  const cls = ['page', 'page-sheet', extraClass].filter(Boolean).join(' ');
  if (forPdf) {
    return `
  <div class="${cls}">
    <div class="page-body">
${inner}
    </div>
  </div>`;
  }
  return `
  <div class="${cls}">
    ${buildRunningHeader(po)}
    <div class="page-body">
${inner}
    </div>
    ${buildRunningFooter(po, { withPageSlot: true })}
  </div>`;
}

function pageFooter(po, pageLabel) {
  return footerHtml(po, pageLabel);
}

function tableCloseFoot(colSpan) {
  return `<tfoot class="tbl-end"><tr><td colspan="${colSpan}"></td></tr></tfoot>`;
}

function priceColgroupHtml() {
  return `<colgroup>
    <col class="col-sl" style="width:5%">
    <col class="col-description" style="width:40%">
    <col class="col-uom" style="width:8%">
    <col class="col-qty" style="width:6%">
    <col class="col-unit-rate" style="width:15%">
    <col class="col-tax" style="width:8%">
    <col class="col-total" style="width:18%">
  </colgroup>`;
}

function lineItemRowHtml(item, index, po) {
  return `
    <tr class="line-item po-line-item" data-block="item-${index}">
      <td class="center col-sl">${index + 1}</td>
      <td class="description col-description"><div class="spec-block">${item.itemName ? `<p><strong>${escapeHtml(item.itemName)}</strong></p>` : ''}${looksLikeHtml(item.description) ? item.description : item.description ? `<p>${escapeHtml(item.description)}</p>` : ''}</div></td>
      <td class="center col-uom">${escapeHtml(item.unit || item.uom || 'Nos')}</td>
      <td class="center col-qty">${escapeHtml(fmtQty(item.quantity))}</td>
      ${amountCellHtml(item.unitPrice, po.currency, 'col-rate col-unit-rate unit-rate-cell')}
      <td class="center col-tax">${escapeHtml(item.taxPercentage ?? item.tax_percentage ?? 0)}%</td>
      ${amountCellHtml(item.total, po.currency, 'col-total total-amount-cell')}
    </tr>`;
}

function priceScheduleTheadHtml(continued = false) {
  const title = continued ? 'PRICE SCHEDULE — Continued' : 'PRICE SCHEDULE';
  return `
    ${priceColgroupHtml()}
    <thead>
    <tr>
      <th class="section-title" colspan="7">${title}</th>
    </tr>
    <tr class="col-heads">
      <th class="col-sl">SI.No</th>
      <th class="col-description">Description Of Work</th>
      <th class="col-uom"><span class="nowrap">UOM</span></th>
      <th class="col-qty">Qty</th>
      <th class="col-rate col-unit-rate">Unit Rate</th>
      <th class="col-tax"><span class="nowrap">GST</span></th>
      <th class="col-total"><span class="nowrap">TotalAmount</span></th>
    </tr>
    </thead>`;
}

function priceTotalsBodyHtml(po) {
  const discount = Number(po.discountAmount ?? po.discount_amount) || 0;
  const discountRow =
    discount > 0
      ? `<tr class="total"><td colspan="6">Discount</td>${amountCellHtml(-discount, po.currency, 'col-total total-amount-cell')}</tr>`
      : '';
  return `
    <tr class="total"><td colspan="6">SubTotal</td>${amountCellHtml(po.subtotal, po.currency, 'col-total total-amount-cell')}</tr>
    <tr class="total"><td colspan="6">Add: GST</td>${amountCellHtml(po.taxAmount, po.currency, 'col-total total-amount-cell')}</tr>
    ${discountRow}
    <tr class="total"><td colspan="6">GrandTotal</td>${amountCellHtml(po.grandTotal, po.currency, 'col-total total-amount-cell')}</tr>
    <tr class="amount-words-row">
      <td colspan="7">
        <div class="amount-words-inner">
          <span class="label">Amount In Words:</span>
          <span class="value">${escapeHtml(numberToIndianWords(po.grandTotal))}</span>
        </div>
      </td>
    </tr>`;
}

function lineItemsHtml(po) {
  const items = po.lineItems || [];
  const rows = items.map((item, index) => lineItemRowHtml(item, index, po)).join('');

  return `
  <div class="table-frame">
  <table class="price">
    ${priceScheduleTheadHtml(false)}
    <tbody class="price-items">
    ${rows}
    </tbody>
    <tbody class="price-totals">
    ${priceTotalsBodyHtml(po)}
    </tbody>
    ${tableCloseFoot(7)}
  </table>
  </div>`;
}

function placeholderText(value, fallback = '—') {
  const text = String(value || '').trim();
  return escapeHtml(text || fallback).replace(/\n/g, '<br>');
}

function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function richTextToPlainLines(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function invoicingAddressPlainHtml(raw) {
  const text = richTextToPlainLines(raw);
  if (!text) return '';
  return escapeHtml(text).replace(/\n/g, '<br>');
}

function isQuoteNoHeader(raw) {
  const text = stripHtmlToText(raw)
    .replace(/\//g, ' ')
    .replace(/\./g, '')
    .replace(/:/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (!text) return false;
  if (
    /^(quote|quotation|rfq)\s*(no|number)(\s*(date|c))?$/.test(text) ||
    /^ref\s*no(\s*date)?$/.test(text)
  ) {
    return true;
  }
  return /^(quote|rfq|quotation)\s*(no|number)\b/.test(text) && text.length <= 48;
}

function blankQuotePlaceholders(html) {
  return String(html || '')
    .replace(/\$aos_quotes_quote_no_c/gi, '')
    .replace(/\$aos_quotes_number/gi, '')
    .replace(/\$aos_quotes_name/gi, '')
    .replace(/\$aos_quotes_rfq_no_c/gi, '');
}

/** Quote No is shown on the header line only — never as a Terms & Conditions row. */
function withoutQuoteNoTerms(terms) {
  return (terms || [])
    .filter((term) => !isQuoteNoHeader(term.termsHeader || term.terms_header || ''))
    .map((term) => ({
      ...term,
      termsDescription: blankQuotePlaceholders(term.termsDescription || term.terms_description || ''),
      terms_description: blankQuotePlaceholders(term.termsDescription || term.terms_description || ''),
    }));
}

/** Prefer dedicated quoteNo; else free text typed in a leftover Quote No / RFQ No terms row. */
function resolveQuoteNo(po) {
  const td = po.poTermsDetails || {};
  const direct = String(
    td.quoteNo || po.quoteNo || td.quote_no || po.quote_no || td.quotationNo || td.rfqNo || td.rfq_no || ''
  ).trim();
  if (direct) return direct;

  for (const term of po.termsClauses || []) {
    const header = term.termsHeader || term.terms_header || '';
    if (!isQuoteNoHeader(header)) continue;
    const desc = String(term.termsDescription || term.terms_description || '');
    const withoutPlaceholders = desc
      .replace(/\$aos_quotes_[a-z0-9_]+/gi, ' ')
      .replace(/\$[a-z0-9_]+/gi, ' ');
    const text = stripHtmlToText(withoutPlaceholders)
      .replace(/^[—–\-]+|[—–\-]+$/g, '')
      .trim();
    if (text) return text;
  }
  return '';
}

function withResolvedQuoteNo(po) {
  const quoteNo = resolveQuoteNo(po);
  const td = { ...(po.poTermsDetails || {}), quoteNo };
  return {
    ...po,
    quoteNo,
    poTermsDetails: td,
    termsClauses: withoutQuoteNoTerms(po.termsClauses),
  };
}

/** Plain text start of an HTML fragment (for detecting typed a./1./I. markers). */
function stripHtmlToPlainStart(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#160;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when LI/paragraph text already starts with a typed list marker (a. / 1. / I. / •). */
function hasTypedListMarker(html) {
  const text = stripHtmlToPlainStart(html);
  return /^(?:[a-z][.)]|[ivxlcdm]{1,6}[.)]|\d{1,3}[.)]|[•·▪◦*·]|(?:[-–—]\s))\s*/i.test(text);
}

/**
 * Editor often creates <ol><li>a. Scope…</li></ol> when users type letter markers
 * AND use the numbered-list button — PDF then renders "1. a. Scope…".
 * Flatten those lists to paragraphs so only the typed marker remains.
 */
function flattenListsWithTypedMarkers(html) {
  let out = String(html || '');
  let guard = 0;
  // Innermost lists first (no nested ul/ol inside)
  const innerListRe =
    /<(ul|ol)\b([^>]*)>((?:(?!<\/?(?:ul|ol)\b)[\s\S])*?)<\/\1>/gi;

  while (guard < 20) {
    guard += 1;
    let changed = false;
    out = out.replace(innerListRe, (full, _tag, _attrs, body) => {
      const lis = [...String(body || '').matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)].map((m) => m[0]);
      if (!lis.length) return full;
      const marked = lis.filter((li) => {
        const inner = li.replace(/^<li\b[^>]*>/i, '').replace(/<\/li>\s*$/i, '');
        return hasTypedListMarker(inner);
      }).length;
      // Majority already have typed markers → drop auto list numbers
      if (marked < Math.ceil(lis.length / 2)) return full;
      changed = true;
      return lis
        .map((li) => {
          const inner = li.replace(/^<li\b[^>]*>/i, '').replace(/<\/li>\s*$/i, '').trim();
          if (!inner) return '';
          if (/^<(p|div|h[1-6])\b/i.test(inner)) return inner;
          return `<p>${inner}</p>`;
        })
        .filter(Boolean)
        .join('');
    });
    if (!changed) break;
  }
  return out;
}

/** Replace clause placeholders with live PO entity + vendor + commercial fields */
function applyClausePlaceholders(html, po) {
  const company = escapeHtml(po.entity || po.entityName || 'Refex Group of Companies');
  const vendor = escapeHtml(po.vendorName || 'Vendor');
  const td = po.poTermsDetails || {};
  const deliveryDate = fmtDateDisplay(po.expectedDeliveryDate) || String(po.expectedDeliveryDate || '').trim();
  const isWorkOrder =
    String(po.purchaseType || '').toLowerCase().replace(/[\s-]+/g, '_') === 'work_order';
  let out = String(html || '')
    // Legacy SugarCRM / letterhead labels
    .replace(/RFQ\s*No\.?/gi, 'Quote No')
    .replace(/RFQ\s*Number/gi, 'Quote Number')
    .replace(/\[Company Name\]/gi, company)
    .replace(/\[Vendor Name\]/gi, vendor)
    .replace(/\$aos_quotes_company_name_c/gi, company)
    .replace(/\$accounts_aos_quotes_1_name_name/gi, vendor)
    .replace(/\$aos_quotes_number/gi, escapeHtml(po.poNumber || ''))
    .replace(/\$aos_quotes_name/gi, '')
    .replace(/\$aos_quotes_quote_no_c/gi, '')
    .replace(/\$aos_quotes_rfq_no_c/gi, '')
    .replace(/\$aos_quotes_inco_terms_c/gi, placeholderText(po.incoterms))
    .replace(/\$aos_quotes_delivery_schedule_c/gi, placeholderText(deliveryDate))
    .replace(
      /\$aos_quotes_shipment_mode_c/gi,
      placeholderText(td.modeOfShipment || po.modeOfShipment)
    )
    .replace(
      /\$aos_quotes_payment_terms_c/gi,
      placeholderText(td.paymentTermsText || po.paymentTerms)
    )
    .replace(/\$aos_quotes_notes_c/gi, placeholderText(po.specialInstructions))
    .replace(
      /\$aos_quotes_site_address_c/gi,
      placeholderText(td.siteAddress || po.deliveryAddress)
    )
    .replace(/\$aos_quotes_contact_person_c/gi, placeholderText(td.siteContactPerson))
    .replace(/\$aos_quotes_site_contact_phone_c/gi, placeholderText(td.siteContactPhone))
    .replace(/\$aos_quotes_contact_person_mail_c/gi, placeholderText(td.siteContactEmail))
    .replace(/\$aos_quotes_project_manager_c/gi, placeholderText(td.projectManagerHo))
    .replace(
      /\$aos_quotes_projectmanagercontactnumber_c/gi,
      placeholderText(td.projectManagerContact)
    )
    .replace(/\$aos_quotes_pm_email_c/gi, placeholderText(td.projectManagerEmail))
    .replace(
      /\$aos_quotes_invoicing_address_c/gi,
      invoicingAddressPlainHtml(td.invoicingAddress || td.locationName) || '—'
    )
    .replace(/\$aos_quotes_original_address_c/gi, placeholderText(td.mailingAddress))
    // SugarCRM Work Order (AOS Invoices) placeholders
    .replace(/\$aos_invoices_company_name_c/gi, company)
    .replace(/\$billing_account_name/gi, vendor)
    .replace(/\$aos_invoices_wo_number_c/gi, escapeHtml(po.poNumber || ''))
    .replace(/\$aos_invoices_create__c/gi, escapeHtml(fmtDateDisplay(po.poDate || po.createdAt) || ''))
    .replace(/\$aos_invoices_ref_no_c/gi, placeholderText(td.quoteNo || po.prNumber))
    .replace(/\$aos_invoices_subject_c/gi, placeholderText(td.subject || po.prTitle || po.title))
    .replace(/\$aos_invoices_scope_c/gi, placeholderText(po.specialInstructions))
    .replace(/\$aos_invoices_completion_schedule_c/gi, placeholderText(deliveryDate))
    .replace(
      /\$aos_invoices_payment_terms_c/gi,
      placeholderText(td.paymentTermsText || po.paymentTerms)
    )
    .replace(/\$aos_invoices_notes_c/gi, placeholderText(po.specialInstructions))
    .replace(
      /\$aos_invoices_site_address_c/gi,
      placeholderText(td.siteAddress || po.deliveryAddress)
    )
    .replace(/\$aos_invoices_site_contact_person_c/gi, placeholderText(td.siteContactPerson))
    .replace(/\$aos_invoices_site_contact_person_phone_c/gi, placeholderText(td.siteContactPhone))
    .replace(/\$aos_invoices_site_contact_person_mail_c/gi, placeholderText(td.siteContactEmail))
    .replace(/\$aos_invoices_projectmanageratho_c/gi, placeholderText(td.projectManagerHo))
    .replace(
      /\$aos_invoices_projectmanagercontactnumber_c/gi,
      placeholderText(td.projectManagerContact)
    )
    .replace(/\$aos_invoices_projectmanageremail_c/gi, placeholderText(td.projectManagerEmail))
    .replace(
      /\$aos_invoices_invoice_address_c/gi,
      invoicingAddressPlainHtml(td.invoicingAddress || td.locationName) || '—'
    )
    .replace(/\$aos_invoices_mailing_address_c/gi, placeholderText(td.mailingAddress));
  if (isWorkOrder) {
    out = out
      .replace(/purchase\s+order\s*\/\s*work\s+order(?:\s*\/\s*service\s+order)?/gi, 'Work Order')
      .replace(/work\s+order\s*\/\s*purchase\s+order/gi, 'Work Order')
      .replace(/PURCHASE\s+ORDER/g, 'WORK ORDER')
      .replace(/Purchase\s+Order/g, 'Work Order')
      .replace(/purchase\s+order/gi, 'work order');
  }
  // Prevent PDF "1. a." / "2. b." when description already has typed letter/number markers
  return flattenListsWithTypedMarkers(out);
}

/** Header may be plain text or rich-text HTML from the editor */
function clauseHeaderHtml(raw, po, fallback = 'Term') {
  const value = String(raw || '').trim();
  if (!value) return escapeHtml(fallback);
  if (looksLikeHtml(value)) return applyClausePlaceholders(value, po);
  return escapeHtml(value);
}

function termsColgroupHtml() {
  return `<colgroup>
    <col class="col-head" style="width:24%">
    <col class="col-terms" style="width:76%">
  </colgroup>`;
}

function annexureColgroupHtml() {
  return `<colgroup>
    <col class="col-sno" style="width:8mm">
    <col class="col-head" style="width:22%">
    <col class="col-terms" style="width:auto">
  </colgroup>`;
}

function termsTheadHtml(_po, continued = false) {
  const title = continued ? 'TERMS AND CONDITIONS — Continued' : 'TERMS AND CONDITIONS';
  return `
          ${termsColgroupHtml()}
          <thead>
            <tr>
              <th class="section-title" colspan="2">${title}</th>
            </tr>
          </thead>`;
}

function termRowHtml(term, po, index) {
  const headerRaw = term.termsHeader || term.terms_header || '';
  if (isQuoteNoHeader(headerRaw)) return '';
  const headerHtml = clauseHeaderHtml(headerRaw, po, 'Term');
  const cellHtml = applyClausePlaceholders(term.termsDescription || term.terms_description || '', po);
  return `
    <tr class="terms-row" data-block="term-${index}">
      <th class="head-col">${headerHtml}</th>
      <td>${cellHtml}</td>
    </tr>`;
}

function tokenizeDescriptionSegment(segment) {
  const seg = String(segment || '').trim();
  if (!seg) return [];

  const blockRe = /<(p|div|h[1-6]|blockquote)\b[^>]*>[\s\S]*?<\/\1>/gi;
  const blocks = [...seg.matchAll(blockRe)].map((m) => ({
    html: m[0],
    kind: /^h[1-6]/i.test(m[1]) ? 'heading' : 'block',
  }));
  if (blocks.length) return blocks;

  const brParts = seg.split(/(?:<br\s*\/?>\s*){2,}/i).map((s) => s.trim()).filter(Boolean);
  if (brParts.length > 1) return brParts.map((html) => ({ html, kind: 'block' }));

  return [{ html: seg, kind: 'block' }];
}

function tokenizeDescriptionHtml(html) {
  const raw = String(html || '').trim();
  if (!raw) return [];

  const tokens = [];
  const listRe = /<(ul|ol)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let cursor = 0;
  let listMatch;
  while ((listMatch = listRe.exec(raw)) !== null) {
    tokenizeDescriptionSegment(raw.slice(cursor, listMatch.index)).forEach((t) => tokens.push(t));
    const lis = [...listMatch[2].matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)].map((m) => m[0]);
    lis.forEach((li) => tokens.push({ html: li, kind: 'li' }));
    cursor = listMatch.index + listMatch[0].length;
  }
  tokenizeDescriptionSegment(raw.slice(cursor)).forEach((t) => tokens.push(t));
  return tokens;
}

function isHeadingToken(tok) {
  if (tok.kind === 'heading') return true;
  const h = tok.html;
  return (
    /<strong\b/i.test(h) ||
    /:\s*<\/(?:p|div|strong|span)>/i.test(h) ||
    /:\s*<\/(?:p|div)>\s*$/i.test(h)
  );
}

function isBulletParagraph(html) {
  const h = String(html || '').trim();
  return (
    /^<p\b[^>]*>\s*(?:&bull;|&#8226;|•|[-*–—]|\d+[.)])\s/i.test(h) ||
    /^<p\b[^>]*>\s*<span[^>]*>\s*(?:&bull;|&#8226;|•|[-*–—]|\d+[.)])\s/i.test(h)
  );
}

function groupDescriptionTokens(tokens) {
  if (!tokens.length) return [''];

  const parts = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const next = tokens[i + 1];

    if (isHeadingToken(tok) && (next?.kind === 'li' || isBulletParagraph(next?.html))) {
      let listHtml = '';
      let j = i + 1;
      while (j < tokens.length && (tokens[j]?.kind === 'li' || isBulletParagraph(tokens[j]?.html))) {
        listHtml += tokens[j].html;
        j += 1;
      }
      if (tokens[i + 1]?.kind === 'li') {
        parts.push(`${tok.html}<ul>${listHtml}</ul>`);
      } else {
        parts.push(tok.html + listHtml);
      }
      i = j;
      continue;
    }
    if (tok.kind === 'li') {
      let listHtml = tok.html;
      let j = i + 1;
      while (tokens[j]?.kind === 'li') {
        listHtml += tokens[j].html;
        j += 1;
      }
      parts.push(`<ul>${listHtml}</ul>`);
      i = j;
      continue;
    }
    parts.push(tok.html);
    i += 1;
  }
  return parts.length ? parts : [''];
}

function ensurePartsPreserveContent(rawHtml, parts) {
  const rawLen = stripHtmlToText(rawHtml).length;
  if (!rawLen) return [''];
  const partsLen = parts.reduce((sum, p) => sum + stripHtmlToText(p).length, 0);
  if (!parts.length || partsLen < rawLen * 0.85) return [String(rawHtml).trim()];
  return parts;
}

/**
 * Split rich-text term descriptions into flowable blocks (paragraphs / bullet groups).
 * Keeps one block per heading+list group — no micro-splitting into tiny rows.
 */
function splitTermDescriptionParts(html) {
  const raw = String(html || '').trim();
  if (!raw) return [''];
  const tokens = tokenizeDescriptionHtml(raw);
  const grouped = groupDescriptionTokens(tokens);
  return ensurePartsPreserveContent(raw, grouped);
}

/** Split only very long bullet lists so rows stay paginable — keeps normal lists in one cell. */
function chunkLargeListHtml(partHtml, maxItems = 10) {
  const lis = [...String(partHtml || '').matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)].map((m) => m[0]);
  if (lis.length <= maxItems) return [partHtml];

  const firstLiIdx = partHtml.search(/<li\b/i);
  const prefix = firstLiIdx > 0 ? partHtml.slice(0, firstLiIdx).trim() : '';
  const prefixOpensList = /<ul\b[^>]*>\s*$/i.test(prefix);
  const chunks = [];
  for (let start = 0; start < lis.length; start += maxItems) {
    const slice = lis.slice(start, start + maxItems).join('');
    if (start === 0 && prefix) {
      chunks.push(prefixOpensList ? `${prefix}${slice}</ul>` : `${prefix}<ul>${slice}</ul>`);
    } else {
      chunks.push(`<ul>${slice}</ul>`);
    }
  }
  return chunks;
}

function termPackRowHtml(term, po, termIndex, partIndex, cellHtml, showHeader, blockId) {
  const headerHtml = showHeader
    ? clauseHeaderHtml(term.termsHeader || term.terms_header, po, 'Term')
    : '';
  const contClass = partIndex > 0 ? ' terms-row-continued' : '';
  return `
    <tr class="terms-row${contClass}" data-block="${blockId}" data-term="${termIndex}">
      <th class="head-col${showHeader ? '' : ' terms-head-continued'}">${headerHtml}</th>
      <td>${cellHtml}</td>
    </tr>`;
}

/** One PDF row per terms clause — full description in a single cell (matches preview). */
export function buildTermPackRows(terms, po) {
  const rows = [];
  (terms || []).forEach((term, termIndex) => {
    const headerRaw = term.termsHeader || term.terms_header || '';
    if (isQuoteNoHeader(headerRaw)) return;

    const descHtml = applyClausePlaceholders(term.termsDescription || term.terms_description || '', po);
    rows.push(termPackRowHtml(term, po, termIndex, 0, descHtml, true, `term-${termIndex}`));
  });
  return rows;
}

function groupPartsIntoChunks(parts, maxParts = 6) {
  if (parts.length <= maxParts) return [parts.join('')];
  const chunks = [];
  for (let i = 0; i < parts.length; i += maxParts) {
    chunks.push(parts.slice(i, i + maxParts).join(''));
  }
  return chunks;
}

/** One row per clause; build large section groups only for page-overflow fallback. */
function buildDescriptionOverflowChunks(descHtml, maxListItems = 25) {
  const raw = String(descHtml || '').trim();
  if (!raw) return [''];

  // Always isolate images/figures so a tall upload cannot clip the preceding text into the footer.
  const imageSplit = splitDescriptionAroundImages(raw);
  if (imageSplit.length > 1) {
    const nested = [];
    for (const piece of imageSplit) {
      if (/<img\b/i.test(piece) || /<figure\b/i.test(piece)) {
        nested.push(piece);
      } else {
        nested.push(...buildDescriptionOverflowChunksWithoutImages(piece, maxListItems));
      }
    }
    return nested.filter((c) => String(c || '').trim());
  }

  return buildDescriptionOverflowChunksWithoutImages(raw, maxListItems);
}

/** Split HTML so each <img>/<figure> is its own paginable chunk (text before/after separate). */
function splitDescriptionAroundImages(html) {
  const raw = String(html || '').trim();
  if (!raw || (!/<img\b/i.test(raw) && !/<figure\b/i.test(raw))) return [raw];

  const parts = [];
  const re = /<figure\b[^>]*>[\s\S]*?<\/figure>|<img\b[^>]*\/?>/gi;
  let cursor = 0;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const before = raw.slice(cursor, match.index).trim();
    if (before) parts.push(before);
    parts.push(match[0]);
    cursor = match.index + match[0].length;
  }
  const after = raw.slice(cursor).trim();
  if (after) parts.push(after);
  return parts.length ? parts : [raw];
}

function buildDescriptionOverflowChunksWithoutImages(descHtml, maxListItems = 25) {
  const raw = String(descHtml || '').trim();
  if (!raw) return [''];

  const lis = [...raw.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi)];
  if (lis.length > maxListItems) {
    return chunkLargeListHtml(raw, maxListItems);
  }

  const parts = splitTermDescriptionParts(raw);
  if (parts.length > 8) {
    return groupPartsIntoChunks(parts, Math.ceil(parts.length / 2));
  }

  return [raw];
}

/** Fallback when a single clause row is taller than one page — split by section / long lists. */
export function buildTermOverflowPackRows(terms, po) {
  const rows = [];
  (terms || []).forEach((term, termIndex) => {
    const headerRaw = term.termsHeader || term.terms_header || '';
    if (isQuoteNoHeader(headerRaw)) return;

    const descHtml = applyClausePlaceholders(term.termsDescription || term.terms_description || '', po);
    const chunks = buildDescriptionOverflowChunks(descHtml);
    chunks.forEach((chunk, chunkIndex) => {
      const isFirst = chunkIndex === 0;
      const blockId = isFirst ? `term-${termIndex}` : `term-${termIndex}-p${chunkIndex}`;
      rows.push(termPackRowHtml(term, po, termIndex, isFirst ? 0 : chunkIndex, chunk, isFirst, blockId));
    });
  });
  return rows;
}

/** Work Order annexure names, matching the "Annexures" row in the WO body. */
const WO_ANNEXURE_I_NAME = 'Commercial Terms & Conditions';
const WO_ANNEXURE_II_NAME = 'General Terms & Conditions for Working at Site';

function annexureSectionName(docLabel, woName) {
  return /work\s*order/i.test(String(docLabel || '')) ? woName : docLabel;
}

function annexureTheadHtml(docLabel, continued = false) {
  const name = annexureSectionName(docLabel, WO_ANNEXURE_I_NAME);
  const title = `ANNEXURE-I — ${escapeHtml(name).toUpperCase()}${continued ? ' — Continued' : ''}`;
  return `
            ${annexureColgroupHtml()}
            <thead>
            <tr>
              <th class="section-title" colspan="3">${title}</th>
            </tr>
            <tr class="col-heads">
              <th class="sno-col">S.NO.</th>
              <th class="head-col">HEADERS</th>
              <th class="col-terms">DESCRIPTION</th>
            </tr>
          </thead>`;
}

function isLongWoDocument(po) {
  const t = String(po?.poType || '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return t === 'long_wo' || t === 'custom_long_wo';
}

function annexureIiTheadHtml(docLabel, continued = false) {
  const name = annexureSectionName(docLabel, WO_ANNEXURE_II_NAME);
  const title = `ANNEXURE-II — ${escapeHtml(name).toUpperCase()}${continued ? ' — Continued' : ''}`;
  return `
            ${annexureColgroupHtml()}
            <thead>
            <tr>
              <th class="section-title" colspan="3">${title}</th>
            </tr>
            <tr class="col-heads">
              <th class="sno-col">S.NO.</th>
              <th class="head-col">HEADERS</th>
              <th class="col-terms">DESCRIPTION</th>
            </tr>
          </thead>`;
}

function annexureRowHtml(item, po, idx, partIndex, cellHtml, showHeader, blockId) {
  const contClass = partIndex > 0 ? ' terms-row-continued' : '';
  const snoCell = showHeader ? `${idx + 1}.` : '';
  const headerCell = showHeader
    ? `<strong>${clauseHeaderHtml(item.termsHeader || item.terms_header, po, 'Header')}</strong>`
    : '';
  return `
      <tr class="terms-row${contClass}" data-block="${blockId}" data-annexure="${idx}">
        <td class="sno-col">${snoCell}</td>
        <td class="head-col">${headerCell}</td>
        <td>${cellHtml}</td>
      </tr>`;
}

/** One PDF row per annexure clause — full description in a single cell (matches preview). */
export function buildAnnexurePackRows(annexure, po) {
  const rows = [];
  (annexure || []).forEach((item, idx) => {
    const descHtml = applyClausePlaceholders(item.termsDescription || item.terms_description || '', po);
    rows.push(annexureRowHtml(item, po, idx, 0, descHtml, true, `annexure-${idx}`));
  });
  return rows;
}

/** Fallback when a single annexure row is taller than one page — split by section / long lists. */
export function buildAnnexureOverflowPackRows(annexure, po) {
  const rows = [];
  (annexure || []).forEach((item, idx) => {
    const descHtml = applyClausePlaceholders(item.termsDescription || item.terms_description || '', po);
    const chunks = buildDescriptionOverflowChunks(descHtml);
    chunks.forEach((chunk, chunkIndex) => {
      const isFirst = chunkIndex === 0;
      const blockId = isFirst ? `annexure-${idx}` : `annexure-${idx}-p${chunkIndex}`;
      rows.push(annexureRowHtml(item, po, idx, isFirst ? 0 : chunkIndex, chunk, isFirst, blockId));
    });
  });
  return rows;
}

function annexurePreviewRows(annexure, po) {
  return (annexure || [])
    .map((item, idx) => {
      const descHtml = applyClausePlaceholders(item.termsDescription || item.terms_description || '', po);
      return annexureRowHtml(item, po, idx, 0, descHtml, true, `annexure-${idx}`);
    })
    .join('');
}

function termsSummaryHtml(po, terms, forPdf) {
  const visible = withoutQuoteNoTerms(terms);
  if (!visible.length) return '';
  const rows = visible.map((term, index) => termRowHtml(term, po, index)).join('');

  return wrapSheet(
    `
      <div class="table-frame">
        <table class="terms terms-compact">
          ${termsTheadHtml(po, false)}
          <tbody>
            ${rows}
          </tbody>
          ${tableCloseFoot(2)}
        </table>
      </div>`,
    'page-terms',
    po,
    forPdf
  );
}

function sanitizeAnnexureHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

/** Drop pasted Word/editor font sizes so Annexure II matches Annexure I body text. */
function stripAnnexureTypographyOverrides(html) {
  let out = String(html || '');
  if (!out) return '';

  // Editor fontSize command + Word paste often use <font size="5"> / face=
  out = out.replace(/<\/?font\b[^>]*>/gi, '');
  // Heading tags render huge in PDF — keep as paragraphs
  out = out.replace(/<h[1-6]\b[^>]*>/gi, '<p>').replace(/<\/h[1-6]>/gi, '</p>');
  // Legacy size / face attributes
  out = out
    .replace(/\ssize\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\sface\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Strip font-size / family / line-height from both " and ' style attrs
  out = out.replace(/style\s*=\s*(["'])([\s\S]*?)\1/gi, (_m, quote, style) => {
    const kept = String(style || '')
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
      .filter((p) => {
        const key = p.split(':')[0].trim().toLowerCase();
        if (!key) return false;
        if (/^mso-/i.test(key)) return false;
        if (
          key === 'font-size' ||
          key === 'font-family' ||
          key === 'font' ||
          key === 'line-height' ||
          key === 'letter-spacing' ||
          key === 'zoom' ||
          key === 'transform'
        ) {
          return false;
        }
        return true;
      });
    return kept.length ? `style=${quote}${kept.join(';')}${quote}` : '';
  });

  return out;
}

/** Normalize pasted Word/Excel tables so PDF columns stay aligned (Annexure I style). */
function normalizeAnnexureIiBodyHtml(html) {
  let out = stripAnnexureTypographyOverrides(sanitizeAnnexureHtml(html));
  if (!out) return '';

  // Drop fixed Word widths that overflow A4 and break column alignment.
  out = out
    .replace(/\s(?:width|height)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\snowrap\b/gi, '')
    .replace(/style\s*=\s*(["'])([\s\S]*?)\1/gi, (_m, quote, style) => {
      const kept = String(style || '')
        .split(';')
        .map((p) => p.trim())
        .filter(Boolean)
        .filter((p) => {
          const key = p.split(':')[0].trim().toLowerCase();
          if (!key) return false;
          if (/^mso-/i.test(key)) return false;
          if (key === 'width' || key === 'height' || key === 'min-width' || key === 'max-width') return false;
          if (key === 'position' || key === 'left' || key === 'top' || key === 'float') return false;
          if (key === 'white-space') return false; // allow wrapping in PDF cells
          if (
            key === 'font-size' ||
            key === 'font-family' ||
            key === 'font' ||
            key === 'line-height' ||
            key === 'letter-spacing'
          ) {
            return false;
          }
          return [
            'text-align',
            'font-weight',
            'font-style',
            'text-decoration',
            'vertical-align',
            'background',
            'background-color',
            'color',
            'border',
            'border-top',
            'border-right',
            'border-bottom',
            'border-left',
            'padding',
          ].includes(key);
        });
      return kept.length ? `style=${quote}${kept.join(';')}${quote}` : '';
    });

  // Excel/Word dual-paste: keep the real <table>, drop sibling screenshot images.
  if (/<table\b/i.test(out)) {
    out = stripImagesOutsideTables(out);
  }

  // Remove Word/Excel colgroup pixel widths — we re-apply % columns below.
  out = out
    .replace(/<colgroup\b[\s\S]*?<\/colgroup>/gi, '')
    .replace(/<col\b[^>]*\/?>/gi, '');

  // Mark pasted tables for consistent PDF layout (Annexure I–like borders + columns).
  out = out.replace(/<table\b([^>]*)>([\s\S]*?)<\/table>/gi, (_m, attrs, inner) => {
    let a = String(attrs || '');
    const body = String(inner || '');
    const firstRow = body.match(/<tr\b[^>]*>([\s\S]*?)<\/tr>/i);
    const cellCount = firstRow
      ? [...firstRow[1].matchAll(/<(?:td|th)\b/gi)].length
      : 0;

    const colClass =
      cellCount === 3
        ? ' annexure-ii-table-3col'
        : cellCount === 4
          ? ' annexure-ii-table-4col'
          : cellCount === 5
            ? ' annexure-ii-table-5col'
            : '';
    if (/class\s*=/i.test(a)) {
      a = a.replace(/class\s*=\s*("|')([^"']*)\1/i, (_cm, q, cls) => {
        const next = `${cls} annexure-ii-table${colClass}`.replace(/\s+/g, ' ').trim();
        return `class=${q}${next}${q}`;
      });
    } else {
      a = ` class="annexure-ii-table${colClass}"${a}`;
    }

    // Strip leftover inline widths on cells so fixed layout can use % cols.
    let cleanedInner = body
      .replace(/\s(?:width|height)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      .replace(/style\s*=\s*(["'])([\s\S]*?)\1/gi, (_sm, quote, style) => {
        const kept = String(style || '')
          .split(';')
          .map((p) => p.trim())
          .filter(Boolean)
          .filter((p) => {
            const key = p.split(':')[0].trim().toLowerCase();
            if (!key) return false;
            if (key === 'width' || key === 'height' || key === 'min-width' || key === 'max-width') return false;
            if (
              key === 'font-size' ||
              key === 'font-family' ||
              key === 'font' ||
              key === 'line-height' ||
              key === 'letter-spacing'
            ) {
              return false;
            }
            return true;
          });
        return kept.length ? `style=${quote}${kept.join(';')}${quote}` : '';
      });

    if (cellCount === 3) {
      cleanedInner =
        `<colgroup>` +
        `<col class="col-sno" style="width:8%" />` +
        `<col class="col-head" style="width:22%" />` +
        `<col class="col-desc" style="width:70%" />` +
        `</colgroup>` +
        cleanedInner;
    } else if (cellCount === 4) {
      // Scope matrix: Sl.No | Description | Owner | OE
      cleanedInner =
        `<colgroup>` +
        `<col style="width:8%" />` +
        `<col style="width:54%" />` +
        `<col style="width:19%" />` +
        `<col style="width:19%" />` +
        `</colgroup>` +
        cleanedInner;
    } else if (cellCount === 5) {
      // Tech spec: Sr No | Equipment | Units | Requirement | Vendor
      cleanedInner =
        `<colgroup>` +
        `<col style="width:7%" />` +
        `<col style="width:22%" />` +
        `<col style="width:10%" />` +
        `<col style="width:28%" />` +
        `<col style="width:33%" />` +
        `</colgroup>` +
        cleanedInner;
    }

    return `<table${a}>${cleanedInner}</table>`;
  });

  return out;
}

/** Remove figures/images that sit outside <table> (clipboard bitmaps of the same table). */
function stripImagesOutsideTables(html) {
  const raw = String(html || '');
  if (!raw) return '';
  const parts = [];
  const re = /<table\b[\s\S]*?<\/table>/gi;
  let cursor = 0;
  let match;
  while ((match = re.exec(raw)) !== null) {
    const before = raw.slice(cursor, match.index);
    parts.push(
      before
        .replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, '')
        .replace(/<img\b[^>]*\/?>/gi, '')
    );
    parts.push(match[0]);
    cursor = match.index + match[0].length;
  }
  parts.push(
    raw
      .slice(cursor)
      .replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, '')
      .replace(/<img\b[^>]*\/?>/gi, '')
  );
  return parts.join('').trim();
}

/**
 * Split Annexure-II description for PDF without breaking pasted tables.
 * Images inside a <table> stay with the table (alignment preserved).
 * Standalone images outside tables become following pages.
 */
function splitAnnexureIiDescriptionPieces(descHtml) {
  const raw = String(descHtml || '').trim();
  if (!raw) return [];

  // Keep whole table payloads intact — splitting on <img> inside cells breaks columns.
  if (/<table\b/i.test(raw)) {
    const parts = [];
    const re = /<table\b[\s\S]*?<\/table>/gi;
    let cursor = 0;
    let match;
    while ((match = re.exec(raw)) !== null) {
      const before = raw.slice(cursor, match.index).trim();
      if (before) {
        // Before-table text may still have standalone images.
        parts.push(...splitStandaloneMediaPieces(before));
      }
      parts.push(match[0]);
      cursor = match.index + match[0].length;
    }
    const after = raw.slice(cursor).trim();
    if (after) parts.push(...splitStandaloneMediaPieces(after));
    return parts.length ? parts : [raw];
  }

  return splitStandaloneMediaPieces(raw);
}

function splitStandaloneMediaPieces(html) {
  const raw = String(html || '').trim();
  if (!raw) return [];
  if (!/<img\b|<figure\b/i.test(raw)) return [raw];
  return raw
    .split(/(?=<figure\b|<img\b)/i)
    .map((p) => p.trim())
    .filter(Boolean);
}

function annexureHtmlIsEmpty(html) {
  return !sanitizeAnnexureHtml(html)
    .replace(/<img\b[^>]*>/gi, 'IMG')
    .replace(/<table\b[\s\S]*?<\/table>/gi, 'TABLE')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function plainAnnexureText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** User annexure labels like ANNEXURE-III / Annexure IV */
function looksLikeAnnexureHeading(text) {
  const t = plainAnnexureText(text);
  if (!t) return false;
  return /^ANNEXURE[\s\-–—_.]*([IVXLC]+|\d+)$/i.test(t);
}

function normalizeAnnexureHeadingLabel(text) {
  const t = plainAnnexureText(text);
  if (!t) return '';
  const m = t.match(/^ANNEXURE[\s\-–—_.]*([IVXLC]+|\d+)$/i);
  if (m) return `ANNEXURE-${String(m[1]).toUpperCase()}`;
  return t.toUpperCase();
}

/**
 * Single PDF top-bar heading.
 * Prefer explicit title; if user typed ANNEXURE-III/IV in Header, use that instead of default ANNEXURE-II.
 */
function resolveAnnexureIiTitleBar(row = {}) {
  const rawTitle = plainAnnexureText(row.title);
  const headerPlain = plainAnnexureText(row.header);
  const titleIsDefault = !rawTitle || /^ANNEXURE[\s\-–—_.]*II$/i.test(rawTitle);

  if (looksLikeAnnexureHeading(headerPlain) && (titleIsDefault || looksLikeAnnexureHeading(rawTitle))) {
    return normalizeAnnexureHeadingLabel(headerPlain);
  }
  if (rawTitle) return normalizeAnnexureHeadingLabel(rawTitle) || rawTitle;
  return 'ANNEXURE-II';
}

/** Long WO default Annexure II uses the Annexure I table. III / IV and other headings stay as text. */
function isDefaultAnnexureIiTableRow(row = {}) {
  return /^ANNEXURE-II$/i.test(resolveAnnexureIiTitleBar(row));
}

/**
 * Scope matrix / tech-spec tables (and image-only uploads) need the full-page Annexure II
 * card — nesting them in S.NO | HEADERS | DESCRIPTION squeezes columns on Long WO.
 */
function annexureIiRowNeedsFullBleed(row = {}) {
  const desc = String(row.description || row.html || '');
  if (/<table\b/i.test(desc)) return true;
  const hasInlineImg = /<img\b|<figure\b/i.test(desc);
  const hasGalleryImg =
    Array.isArray(row.images) && row.images.some((img) => String(img?.src || img?.url || '').trim());
  if (!(hasInlineImg || hasGalleryImg)) return false;
  const withoutMedia = desc
    .replace(/<figure\b[\s\S]*?<\/figure>/gi, '')
    .replace(/<img\b[^>]*\/?>/gi, '');
  return annexureHtmlIsEmpty(withoutMedia) || plainAnnexureText(withoutMedia).length < 40;
}

/** Split Long WO Annexure II: clause text → 3-col shell; tables/images → full-bleed pages. */
function partitionAnnexureIiRowsForLongWo(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const tableRows = [];
  const textRows = [];
  for (const row of list) {
    if (isDefaultAnnexureIiTableRow(row) && !annexureIiRowNeedsFullBleed(row)) {
      tableRows.push(row);
    } else {
      textRows.push(row);
    }
  }
  return { tableRows, textRows };
}

function annexureIiItemHtml(row, opts = {}) {
  const {
    includeTitle = true,
    includeHeader = true,
    includeBody = true,
    includeImages = true,
    includeComments = true,
    rowIndex = null,
  } = opts;
  const titleText = resolveAnnexureIiTitleBar(row);
  const headerHtml = stripAnnexureTypographyOverrides(sanitizeAnnexureHtml(row.header || ''));
  const headerPlain = plainAnnexureText(row.header);
  const bodyHtml = includeBody ? normalizeAnnexureIiBodyHtml(row.description || '') : '';
  const extraImages = includeImages
    ? (row.images || [])
        .map((img) => {
          const src = String(img.src || '').trim();
          if (!src) return '';
          const caption = String(img.caption || '').trim();
          return `<figure class="annexure-figure"><img src="${safeImgSrc(src)}" alt="" />${
            caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''
          }</figure>`;
        })
        .join('')
    : '';
  const comments = includeComments ? String(row.comments || '').trim() : '';
  // Do not render a second heading when Header is the annexure label (already on the gray bar)
  const headerIsDuplicateTitle =
    !headerPlain ||
    looksLikeAnnexureHeading(headerPlain) ||
    headerPlain.toUpperCase() === titleText.toUpperCase();
  const hasHeader =
    includeHeader &&
    headerHtml &&
    !annexureHtmlIsEmpty(headerHtml) &&
    !headerIsDuplicateTitle;
  const hasBody = Boolean(String(bodyHtml || '').trim() && !annexureHtmlIsEmpty(bodyHtml));
  const hasImages = Boolean(String(extraImages || '').trim());
  const hasComments = Boolean(comments);
  if (!hasHeader && !hasBody && !hasImages && !hasComments) return '';

  const rowAttr =
    rowIndex != null && Number.isFinite(Number(rowIndex))
      ? ` data-annexure-ii-row="${Number(rowIndex)}"`
      : '';

  return `
      <div class="annexure-ii"${rowAttr}>
        ${includeTitle ? `<div class="annexure-ii-title">${escapeHtml(titleText)}</div>` : ''}
        ${hasHeader ? `<div class="annexure-ii-header">${headerHtml}</div>` : ''}
        <div class="annexure-ii-body">${bodyHtml}${extraImages}${
          hasComments
            ? `<p class="annexure-ii-comments"><strong>Comments:</strong> ${escapeHtml(comments)}</p>`
            : ''
        }</div>
      </div>`;
}

/**
 * Build Annexure-II PDF blocks — one card per editor row (full table, in order).
 * Page packing fills space; overflow repair splits tables only when needed.
 */
export function buildAnnexureIiPdfBlocks(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const blocks = [];

  list.forEach((row, idx) => {
    const html = annexureIiItemHtml(row, { rowIndex: idx });
    if (!html || !String(html).trim()) return;
    blocks.push({
      key: `annexure-ii-${idx}`,
      rowIndex: idx,
      html,
    });
  });

  return blocks;
}

function annexureIiDescriptionHtml(row, po) {
  const bodyHtml = applyClausePlaceholders(normalizeAnnexureIiBodyHtml(row.description || ''), po);
  const extraImages = (row.images || [])
    .map((img) => {
      const src = String(img.src || '').trim();
      if (!src) return '';
      const caption = String(img.caption || '').trim();
      return `<figure class="annexure-figure"><img src="${safeImgSrc(src)}" alt="" />${
        caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''
      }</figure>`;
    })
    .join('');
  const comments = String(row.comments || '').trim();
  return `${bodyHtml}${extraImages}${
    comments ? `<p class="annexure-ii-comments"><strong>Comments:</strong> ${escapeHtml(comments)}</p>` : ''
  }`;
}

function annexureIiTableRowHtml(row, po, idx, partIndex, cellHtml, showHeader, blockId) {
  const contClass = partIndex > 0 ? ' terms-row-continued' : '';
  const snoCell = showHeader ? `${idx + 1}.` : '';
  const headerCell = showHeader
    ? `<strong>${clauseHeaderHtml(row.header || '', po, 'Header')}</strong>`
    : '';
  return `
      <tr class="terms-row${contClass}" data-block="${blockId}" data-annexure-ii="${idx}">
        <td class="sno-col">${snoCell}</td>
        <td class="head-col">${headerCell}</td>
        <td>${cellHtml}</td>
      </tr>`;
}

/** Long WO Annexure II — same S.NO / HEADERS / DESCRIPTION table as Annexure I. */
export function buildAnnexureIiTableRows(rows, po) {
  return (rows || []).map((row, idx) =>
    annexureIiTableRowHtml(
      row,
      po,
      idx,
      0,
      annexureIiDescriptionHtml(row, po),
      true,
      `annexure-ii-row-${idx}`
    )
  );
}

export function buildAnnexureIiOverflowRows(rows, po) {
  const out = [];
  (rows || []).forEach((row, idx) => {
    const cell = annexureIiDescriptionHtml(row, po);
    const chunks = buildDescriptionOverflowChunks(cell);
    chunks.forEach((chunk, chunkIndex) => {
      const isFirst = chunkIndex === 0;
      const blockId = isFirst ? `annexure-ii-row-${idx}` : `annexure-ii-row-${idx}-p${chunkIndex}`;
      out.push(
        annexureIiTableRowHtml(row, po, idx, isFirst ? 0 : chunkIndex, chunk, isFirst, blockId)
      );
    });
  });
  return out;
}

function annexureIiPagesHtml(po, docLabel = 'Purchase Order', forPdf) {
  const rows = parseAnnexureIi(po.annexureIiRows || po.annexureIiHtml || po.annexure_ii_html || '').filter(
    (row) => !annexureIiRowIsEmpty(row)
  );
  if (!rows.length) return '';

  const longWo = isLongWoDocument(po);
  const { tableRows, textRows } = longWo
    ? partitionAnnexureIiRowsForLongWo(rows)
    : { tableRows: [], textRows: rows };

  const tableSheet = tableRows.length
    ? wrapSheet(
        `
      <div class="table-frame">
        <table class="terms terms-compact annexure-table">
          ${annexureIiTheadHtml(docLabel, false)}
          <tbody>
            ${buildAnnexureIiTableRows(tableRows, po).join('')}
          </tbody>
          ${tableCloseFoot(3)}
        </table>
      </div>`,
        'page-annexure',
        po,
        forPdf
      )
    : '';

  const textSheets = textRows
    .map((row, idx) => wrapSheet(annexureIiItemHtml(row, { rowIndex: idx }), 'page-annexure-ii', po, forPdf))
    .join('');

  return `${tableSheet}${textSheets}`;
}

function annexurePagesHtml(po, annexure, _poTypeLabel, docLabel = 'Purchase Order', forPdf) {
  if (!annexure?.length) return '';

  const rows = annexurePreviewRows(annexure, po);

  return wrapSheet(
    `
      <div class="table-frame">
        <table class="terms terms-compact annexure-table">
          ${annexureTheadHtml(docLabel, false)}
          <tbody>
            ${rows}
          </tbody>
          ${tableCloseFoot(3)}
        </table>
      </div>`,
    'page-annexure',
    po,
    forPdf
  );
}

function isMugeshSignName(name) {
  return String(name || '').trim().toLowerCase().startsWith('mugesh');
}

function isMeetSignName(name) {
  return String(name || '').trim().toLowerCase().startsWith('meet');
}

function isSusmithaSignName(name) {
  return String(name || '').trim().toLowerCase().includes('susmitha');
}

function signatoryDesignation(signatureOrSignatory, mugeshApproval) {
  if (isMeetSignName(signatureOrSignatory?.name)) return 'COO-RGML';
  const given = String(signatureOrSignatory?.designation || '').trim();
  if (given) return given;
  if (isSusmithaSignName(signatureOrSignatory?.name)) return '';
  if (mugeshApproval || isMugeshSignName(signatureOrSignatory?.name)) return 'IT Infrastructure Head';
  return 'SCM - Head';
}

function mugeshDisplayName(name) {
  if (isMugeshSignName(name)) return 'Mugesh M';
  return String(name || '');
}

function requesterPoSignatoryName(signatureOrSignatory, mugeshApproval) {
  const name = String(signatureOrSignatory?.name || '').trim();
  if (isSusmithaSignName(name)) return name;
  if (mugeshApproval || isMugeshSignName(name)) return 'Mugesh M';
  return name;
}

function specialNotesInnerHtml(po, options = {}) {
  const signature = options.signature;
  const entityLabel = po.entity || 'Refex Group of Companies';
  const mugeshApproval =
    options.mugeshApproval === true ||
    isMugeshSignName(signature?.name) ||
    isMugeshSignName(options.signatory?.name) ||
    isSusmithaSignName(signature?.name) ||
    isSusmithaSignName(options.signatory?.name);
  const td = po.poTermsDetails || {};
  const siteAddress = td.siteAddress || po.deliveryAddress || '';
  return `
    <div class="special-notes">
      <p><strong>SPECIAL NOTES (if any):</strong></p>
      ${siteAddress ? `<p><span class="lbl">Site Address:</span> ${escapeHtml(siteAddress).replace(/\n/g, '<br>')}</p>` : ''}
      ${td.siteContactPerson || td.siteContactPhone || td.siteContactEmail ? `<p><span class="lbl">Contact person at the site:</span> Name: ${escapeHtml(td.siteContactPerson || '—')}, Phone: ${escapeHtml(td.siteContactPhone || '—')}, Email: ${escapeHtml(td.siteContactEmail || '—')}</p>` : ''}
      ${td.projectManagerHo || td.projectManagerContact || td.projectManagerEmail ? `<p><span class="lbl">Project Manager at the head office:</span> ${escapeHtml(td.projectManagerHo || '—')}, Phone: ${escapeHtml(td.projectManagerContact || '—')}, Email: ${escapeHtml(td.projectManagerEmail || '—')}</p>` : ''}
      ${td.invoicingAddress || td.locationName || td.buyerGstNo ? `<div><p><span class="lbl">Invoicing address:</span></p><p>${escapeHtml(entityLabel)},</p> ${(() => {
        const raw = String(td.invoicingAddress || '').trim();
        const body = invoicingAddressPlainHtml(raw);
        if (body) return `<div class="inv-addr-plain">${body}</div>`;
        const lines = [
          !raw && td.locationName ? td.locationName : '',
          td.buyerGstNo ? `GSTIN: ${td.buyerGstNo}` : '',
        ].filter(Boolean);
        return `<div class="inv-addr-plain">${escapeHtml(lines.join('\n')).replace(/\n/g, '<br>')}</div>`;
      })()}</div>` : ''}
      ${td.mailingAddress ? `<p><span class="lbl">Original invoice to be sent at:</span></p><p><strong>Refex Group of Companies,</strong></p><p>${escapeHtml(td.mailingAddress).replace(/\n/g, '<br>')}</p>` : ''}
      ${td.reasonForCancellation ? `<p><span class="lbl">Reason For Cancellation:</span> ${escapeHtml(td.reasonForCancellation).replace(/\n/g, '<br>')}</p>` : ''}
      ${po.specialInstructions ? `<p><span class="lbl">Note:</span> ${escapeHtml(po.specialInstructions).replace(/\n/g, '<br>')}</p>` : ''}
      ${signature ? `
      <p><strong>FOR ${escapeHtml(entityLabel)},</strong></p>
      <div class="sig-space">
        ${signature.imageDataUrl
          ? `<img class="sig-img${signature.dsc ? ' sig-dsc' : ''}" src="${signature.imageDataUrl}" alt="${signature.dsc ? 'Digital Signature Certificate' : 'Authorized Signature'}" />`
          : ''}
        ${signature.dsc && !signature.imageDataUrl ? `
        <div class="dsc-box">
          <div class="dsc-title">Digitally signed using DSC</div>
          <p>Signed by: <strong>${escapeHtml(signature.dsc.holderName || signature.name || '')}</strong></p>
          <p>Certificate serial: ${escapeHtml(signature.dsc.serial || '—')}</p>
          <p>Issued by: ${escapeHtml(signature.dsc.issuer || '—')}</p>
          <p>Valid till: ${escapeHtml(signature.dsc.validTill || '—')}</p>
          <p>Date / time: ${escapeHtml(signature.date || '')}</p>
        </div>` : ''}
      </div>
      <p>${escapeHtml(signature.date)}<br>
      ${mugeshApproval ? '' : `<strong>Authorized Signatory${signature.dsc ? ' (DSC)' : ''}</strong><br>`}
      Name: ${escapeHtml(requesterPoSignatoryName(signature, mugeshApproval) || signature.name)}<br>
      Designation: ${escapeHtml(signatoryDesignation(signature, mugeshApproval))}</p>` : options.signatory ? `
      <p><strong>FOR ${escapeHtml(entityLabel)},</strong></p>
      <div class="sig-space"></div>
      <p>${mugeshApproval ? '' : '<strong>Authorized Signatory</strong><br>'}
      Name: ${escapeHtml(requesterPoSignatoryName(options.signatory, mugeshApproval) || mugeshDisplayName(options.signatory.name || ''))}<br>
      Designation: ${escapeHtml(signatoryDesignation(options.signatory, mugeshApproval))}</p>` : mugeshApproval ? `
      <p><strong>FOR ${escapeHtml(entityLabel)},</strong></p>
      <div class="sig-space"></div>
      <p>Name: ${escapeHtml(requesterPoSignatoryName(options.signatory || signature, mugeshApproval) || 'Mugesh M')}<br>
      Designation: ${escapeHtml(signatoryDesignation(options.signatory || signature, mugeshApproval) || 'IT Infrastructure Head')}</p>` : `
      <p><strong>FOR ${escapeHtml(entityLabel)},</strong></p>
      <div class="sig-space"></div>
      <p><strong>Authorized Signatory</strong><br>
      Name: ____________________<br>
      Designation: SCM - Head</p>`}
    </div>`;
}

function acknowledgmentInnerHtml(po) {
  return `
    <div class="ack-box">
      <p><strong>Acknowledgment and Acceptance by Seller/Supplier</strong></p>
      <p>We received, read, and understood the terms and conditions mentioned in this order. We hereby acknowledge, confirm and accept the above terms and conditions and the same shall be binding on us as &ldquo;Seller&rdquo;.</p>
      <p><strong>FOR ${escapeHtml(po.vendorName)},</strong></p>
      <div class="sig-gap"></div>
      <p><strong>Authorized Signatory</strong><br>
      <strong>Dated:</strong><br>
      <strong>Place:</strong></p>
    </div>`;
}

function specialNotesAndAckHtml(po, options = {}) {
  const forPdf = options.forPdf === true;
  return wrapSheet(
    `<div class="notes-ack-stack">
      ${specialNotesInnerHtml(po, options)}
      ${acknowledgmentInnerHtml(po)}
    </div>`,
    'page-notes',
    po,
    forPdf
  );
}

/** Letterhead master often embeds a "PURCHASE ORDER" / "WORK ORDER" title — strip so it doesn't duplicate .title */
function adaptLetterheadHeader(html, isWorkOrder) {
  if (!html) return '';
  let out = String(html);
  const gap = '(?:\\s|&nbsp;|&#160;)*';
  const openInline = `(?:<(?:strong|b|span|em)[^>]*>${gap})*`;
  const closeInline = `(?:${gap}<\\/(?:strong|b|span|em)>)*`;
  const titleText = `(?:PURCHASE|WORK)${gap}ORDER(?:${gap}[-:]?${gap}\\d+)?`;
  const titleBlock = new RegExp(
    `<(p|h[1-6]|div)([^>]*)>${gap}${openInline}${titleText}${closeInline}${gap}<\\/\\1>`,
    'gi'
  );
  out = out.replace(titleBlock, '');
  out = out.replace(/RFQ\s*No\.?/gi, 'Quote No').replace(/RFQ\s*Number/gi, 'Quote Number');
  out = out.replace(/Ref\.?\s*No\s*\/?\s*Date\.?/gi, 'Quote No');
  // Drop empty spacer paragraphs that letterhead masters often leave behind
  out = out
    .replace(/<(p|div)([^>]*)>(?:\s|&nbsp;|&#160;|<br\s*\/?>)*<\/\1>/gi, '')
    .replace(/(<(?:p|div)[^>]*>)\s*(?:&nbsp;|&#160;|<br\s*\/?>)+\s*(<\/(?:p|div)>)/gi, '');
  if (isWorkOrder) {
    out = out
      .replace(/purchase\s+order\s*\/\s*work\s+order(?:\s*\/\s*service\s+order)?/gi, 'Work Order')
      .replace(/PURCHASE\s+ORDER/g, 'WORK ORDER')
      .replace(/Purchase\s+Order/g, 'Work Order')
      .replace(/purchase\s+order/gi, 'work order');
  }
  return out.trim();
}

function poIntroHtml(po) {
  const isWorkOrder =
    String(po.purchaseType || '').toLowerCase().replace(/[\s-]+/g, '_') === 'work_order';
  const docLabel = isWorkOrder ? 'Work Order' : 'Purchase Order';
  const docTitle = isWorkOrder ? 'WORK ORDER' : 'PURCHASE ORDER';
  const vendorAddress = String(po.vendorAddress || '').trim() || 'Address not available';
  const vendorGst = String(po.vendorGst || '').trim() || '—';
  const vendorPan = String(po.vendorPan || '').trim() || '—';
  const vendorPhone = String(po.vendorPhone || '').trim() || '—';
  const subjectFallback = (po.poTermsDetails && po.poTermsDetails.subject) || po.prTitle || docLabel;
  const letterheadHtml = adaptLetterheadHeader(po.letterheadHeader, isWorkOrder);
  const quoteNo = resolveQuoteNo(po);
  const quoteNoText = quoteNo || '—';
  const poDateText =
    fmtDateDisplay(po.poDate || po.createdAt || new Date()) ||
    String(po.poDate || '').trim() ||
    '—';
  return `
    <div class="title">${docTitle}</div>
    <div class="po-meta">
      <span>${escapeHtml(docLabel)} No. &nbsp;${escapeHtml(po.poNumber || '—')}</span>
      <span>Date: ${escapeHtml(poDateText)}</span>
    </div>
    ${letterheadHtml ? `<div class="letterhead-block">${letterheadHtml}</div>` : ''}
    <div class="info-box">
      <p><strong>To</strong></p>
      <p><strong>${escapeHtml(po.vendorName)},</strong></p>
      <p>${escapeHtml(vendorAddress).replace(/\n/g, '<br>')}</p>
      <p><strong>GST No:</strong> ${escapeHtml(vendorGst)}</p>
      <p><strong>PAN No:</strong> ${escapeHtml(vendorPan)}</p>
      <p><strong>Email:</strong> <a href="mailto:${escapeHtml(po.vendorEmail)}">${escapeHtml(po.vendorEmail)}</a></p>
      <p><strong>Phone:</strong> ${escapeHtml(vendorPhone)}</p>
      <p><strong>Quote No:</strong> ${escapeHtml(quoteNoText)}</p>
      <p><strong>Subject:</strong> ${escapeHtml(subjectFallback)}</p>
    </div>`;
}

export function buildPoDocumentHtml(poInput, options = {}) {
  const po = withResolvedQuoteNo(poInput || {});
  const isWorkOrder =
    String(po.purchaseType || '').toLowerCase().replace(/[\s-]+/g, '_') === 'work_order';
  const docLabel = isWorkOrder ? 'Work Order' : 'Purchase Order';
  const poTypeLabel =
    PO_TYPE_LABELS[po.poType] ||
    (isWorkOrder ? PO_TYPE_LABELS.short_wo : PO_TYPE_LABELS.short_po);
  const forPdf = options.forPdf === true;
  const bodyClass = forPdf ? 'po-document po-document-pdf' : 'po-document po-document-preview';

  const page1 = wrapSheet(
    `
    ${poIntroHtml(po)}
    ${lineItemsHtml(po)}`,
    '',
    po,
    forPdf
  );

  const terms = po.termsClauses || [];
  const annexure = po.annexureClauses || [];

  const content = `
${page1}
${termsSummaryHtml(po, terms, forPdf)}
${annexurePagesHtml(po, annexure, poTypeLabel, docLabel, forPdf)}
${annexureIiPagesHtml(po, docLabel, forPdf)}
${specialNotesAndAckHtml(po, { ...options, forPdf })}`;

  const bodyHtml = forPdf ? content : numberPreviewPages(content);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(docLabel)} - ${escapeHtml(po.poNumber)}</title>
<style>${PO_STYLES}</style>
</head>
<body class="${bodyClass}">
${bodyHtml}
</body>
</html>`;
}

/**
 * Structured fragments for JS page-packing (PDF only).
 * Preview continues to use buildPoDocumentHtml().
 */
export function buildPoPdfParts(poInput, options = {}) {
  const po = withResolvedQuoteNo(poInput || {});
  const isWorkOrder =
    String(po.purchaseType || '').toLowerCase().replace(/[\s-]+/g, '_') === 'work_order';
  const docLabel = isWorkOrder ? 'Work Order' : 'Purchase Order';
  const items = po.lineItems || [];
  const terms = withoutQuoteNoTerms(po.termsClauses || []);
  const annexure = po.annexureClauses || [];
  const annexureIi = parseAnnexureIi(po.annexureIiRows || po.annexureIiHtml || po.annexure_ii_html || '').filter(
    (row) => !annexureIiRowIsEmpty(row)
  );
  const longWo = isLongWoDocument(po);
  const { tableRows: annexureIiTableSource, textRows: annexureIiTextSource } = longWo
    ? partitionAnnexureIiRowsForLongWo(annexureIi)
    : { tableRows: [], textRows: annexureIi };
  const longWoAnnexureIi = annexureIiTableSource.length > 0;

  return {
    docLabel,
    poNumber: po.poNumber,
    headerHtml: buildRunningHeader(po),
    footerHtml: buildRunningFooter(po),
    detailsHtml: poIntroHtml(po),
    priceThead: priceScheduleTheadHtml(false),
    priceTheadContinued: priceScheduleTheadHtml(true),
    itemRows: items.map((item, index) => lineItemRowHtml(item, index, po)),
    totalsRows: priceTotalsBodyHtml(po),
    termsThead: terms.length ? termsTheadHtml(po, false) : '',
    termsTheadContinued: terms.length ? termsTheadHtml(po, true) : '',
    termRows: terms.map((term, index) => termRowHtml(term, po, index)).filter(Boolean),
    termPackRows: buildTermPackRows(terms, po),
    termOverflowRows: buildTermOverflowPackRows(terms, po),
    annexureThead: annexure.length ? annexureTheadHtml(docLabel, false) : '',
    annexureTheadContinued: annexure.length ? annexureTheadHtml(docLabel, true) : '',
    annexureSimpleRows: annexure.map((item, idx) => {
      const descHtml = applyClausePlaceholders(item.termsDescription || item.terms_description || '', po);
      return annexureRowHtml(item, po, idx, 0, descHtml, true, `annexure-${idx}`);
    }),
    annexureRows: buildAnnexurePackRows(annexure, po),
    annexureOverflowRows: buildAnnexureOverflowPackRows(annexure, po),
    annexureIiThead: longWoAnnexureIi ? annexureIiTheadHtml(docLabel, false) : '',
    annexureIiTheadContinued: longWoAnnexureIi ? annexureIiTheadHtml(docLabel, true) : '',
    annexureIiTableRows: longWoAnnexureIi ? buildAnnexureIiTableRows(annexureIiTableSource, po) : [],
    annexureIiOverflowRows: longWoAnnexureIi ? buildAnnexureIiOverflowRows(annexureIiTableSource, po) : [],
    annexureIiBlocks: buildAnnexureIiPdfBlocks(annexureIiTextSource),
    notesHtml: specialNotesInnerHtml(po, options),
    ackHtml: acknowledgmentInnerHtml(po),
  };
}
