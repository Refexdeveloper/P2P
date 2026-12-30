import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import pool from '../config/db.js';
import { downloadFromGcs, downloadFromGcsIfRenderHash, gcsEnabled, awaitGcsUpload } from './gcsStorage.js';
import {
  buildPoDocumentHtml,
  buildPoPdfParts,
} from '../templates/poDocumentTemplate.js';
import { PO_STYLES } from '../templates/poDocumentTemplate.styles.js';
import {
  buildSignatureRenderOptions,
  buildSignatureRenderOptionsAsync,
  getDefaultMugeshSignatureDataUrl,
  getDefaultSusmithaSignatureDataUrl,
  getDefaultRequesterPoSignerSignatureDataUrl,
} from './signatureService.js';
import { isSusmithaActor } from '../templates/emailUtils.js';
import { lookupEmployeeDesignation } from './refexOneService.js';
import { parseAnnexureIi, serializeAnnexureIi } from '../utils/annexureIi.js';

const MUGESH_PO_DESIGNATION = 'IT Infrastructure Head';
const SUSMITHA_EMAIL = 'susmitha.s@refex.co.in';
const MUGESH_EMAIL = 'mugesh.m@refex.co.in';

function requesterPoSignatoryHint(po, options = {}) {
  const email = String(
    po?.signerEmail ||
      po?.signer_email ||
      po?.signatureEmail ||
      options?.signature?.email ||
      ''
  )
    .trim()
    .toLowerCase();
  const name = String(
    po?.signerName || po?.signatureName || po?.signature_name || options?.signature?.name || ''
  ).trim();
  if (isSusmithaActor({ email, name })) {
    return {
      name: name && /susmitha/i.test(name) ? name : 'Susmitha S',
      designation: String(
        po?.signerDesignation || po?.signer_designation || options?.signature?.designation || ''
      ).trim(),
      email: email || SUSMITHA_EMAIL,
      imageDataUrl: getDefaultSusmithaSignatureDataUrl(),
    };
  }
  return {
    name: 'Mugesh M',
    designation:
      String(po?.signerDesignation || po?.signer_designation || options?.signature?.designation || '').trim() ||
      MUGESH_PO_DESIGNATION,
    email: email || MUGESH_EMAIL,
    imageDataUrl: getDefaultMugeshSignatureDataUrl(),
  };
}

export async function attachRequesterPoSigner(po) {
  if (!isRequesterCreatedPo(po)) return po;
  const prId = Number(po?.prId || po?.pr_id || 0);
  const signerId = Number(po?.signerId || po?.signer_id || 0);
  let user = null;
  if (signerId) {
    const [rows] = await pool.query(
      `SELECT id, name, email, designation, role FROM users WHERE id = ? LIMIT 1`,
      [signerId]
    );
    user = rows[0] || null;
  }
  if (!user && prId) {
    const [rows] = await pool.query(
      `SELECT u.id, u.name, u.email, u.designation, u.role
       FROM workflow_tasks wt
       JOIN users u ON u.id = wt.assigned_user_id
       WHERE wt.pr_id = ? AND wt.task_type = 'PO_MUGESH_SIGN'
       ORDER BY wt.id DESC
       LIMIT 1`,
      [prId]
    );
    user = rows[0] || null;
  }
  if (!user) return po;

  let designation = String(po?.signerDesignation || po?.signer_designation || user.designation || '').trim();
  if (!designation) {
    designation = await lookupEmployeeDesignation(user.email);
    if (designation && user.id) {
      await pool
        .query(`UPDATE users SET designation = ? WHERE id = ? AND (designation IS NULL OR designation = '')`, [
          designation,
          user.id,
        ])
        .catch(() => {});
    }
  }
  const susmitha = isSusmithaActor(user);
  return {
    ...po,
    signerId: user.id,
    signerEmail: user.email,
    signerName: susmitha ? String(user.name || '').trim() || 'Susmitha S' : 'Mugesh M',
    signatureName: susmitha
      ? String(po.signatureName || po.signature_name || user.name || 'Susmitha S').trim()
      : po.signatureName || po.signature_name || 'Mugesh M',
    signerDesignation: designation || (susmitha ? '' : MUGESH_PO_DESIGNATION),
  };
}

function withResolvedSignature(po, options = {}) {
  // Never inject a signature onto unsigned / pending-approval drafts
  const forceUnsigned = options.signed === false;
  const hasStoredSign = Boolean(
    po?.signedAt ||
      po?.signed_at ||
      po?.signedPdfPath ||
      po?.signed_pdf_path ||
      po?.signatureImagePath ||
      po?.signature_image_path ||
      po?.signatureImageData ||
      po?.signature_image_data ||
      options.signed
  );
  let resolved;
  if (forceUnsigned || !hasStoredSign) {
    resolved = { ...options, signature: options.signature || undefined, signed: false };
  } else {
    const signature = options.signature || buildSignatureRenderOptions(po);
    resolved = { ...options, signature };
  }
  if (!isRequesterCreatedPo(po)) return resolved;
  const approved = String(po?.poSignStep || po?.po_sign_step || '') === 'signed';
  const signatory = requesterPoSignatoryHint(po, resolved);
  const signedImage = approved
    ? getDefaultRequesterPoSignerSignatureDataUrl(signatory) ||
      signatory.imageDataUrl ||
      resolved.signature?.imageDataUrl ||
      null
    : null;
  resolved = { ...resolved, mugeshApproval: true };
  if (resolved.signature) {
    return {
      ...resolved,
      mugeshApproval: true,
      signature: {
        ...resolved.signature,
        name: signatory.name,
        designation: signatory.designation || (isSusmithaActor(signatory) ? '' : resolved.signature.designation),
        imageDataUrl: signedImage || undefined,
        dsc: undefined,
      },
    };
  }
  return {
    ...resolved,
    mugeshApproval: true,
    signature: approved
      ? {
          name: signatory.name,
          designation: signatory.designation,
          imageDataUrl: signedImage || undefined,
        }
      : undefined,
    signatory: { name: signatory.name, designation: signatory.designation },
  };
}

function isRequesterCreatedPo(po) {
  return (
    ['l1', 'mugesh', 'requester', 'signed'].includes(String(po?.poSignStep || po?.po_sign_step || '')) ||
    String(po?.poCreationBy || po?.po_creation_by || '') === 'requester'
  );
}

async function requesterPoSignatoryPreview(po, options = {}) {
  const hint = requesterPoSignatoryHint(po, options);
  const [rows] = await pool.query(
    `SELECT name, designation, email FROM users WHERE LOWER(email) = LOWER(?) LIMIT 1`,
    [hint.email]
  );
  const row = rows[0];
  const susmitha = isSusmithaActor({ email: hint.email, name: row?.name || hint.name });
  return {
    name: susmitha ? String(row?.name || '').trim() || hint.name : hint.name,
    designation: String(row?.designation || '').trim() || hint.designation,
    email: hint.email,
    imageDataUrl: hint.imageDataUrl,
  };
}

async function withResolvedSignatureAsync(po, options = {}) {
  const signedPo = await attachRequesterPoSigner(po);
  const base = withResolvedSignature(signedPo, options);
  let resolved = base;
  if (!(base.signed === false || base.signature?.imageDataUrl || base.signature?.dsc) && !options.signature) {
    const signature = await buildSignatureRenderOptionsAsync(signedPo);
    if (signature) resolved = { ...base, signature };
  }
  if (!isRequesterCreatedPo(signedPo)) return resolved;
  const preview = await requesterPoSignatoryPreview(signedPo, resolved);
  const approved = String(signedPo?.poSignStep || signedPo?.po_sign_step || '') === 'signed';
  const signedImage = approved
    ? getDefaultRequesterPoSignerSignatureDataUrl(preview) ||
      preview.imageDataUrl ||
      resolved.signature?.imageDataUrl ||
      null
    : null;
  resolved = { ...resolved, mugeshApproval: true };
  if (resolved.signature) {
    return {
      ...resolved,
      mugeshApproval: true,
      signature: {
        ...resolved.signature,
        name: preview.name,
        designation: preview.designation || (isSusmithaActor(preview) ? '' : resolved.signature.designation),
        imageDataUrl: signedImage || undefined,
        dsc: undefined,
      },
    };
  }
  return {
    ...resolved,
    mugeshApproval: true,
    signature: approved
      ? {
          name: preview.name,
          designation: preview.designation,
          imageDataUrl: signedImage || undefined,
        }
      : undefined,
    signatory: preview,
  };
}

export function buildPoHtml(po, options = {}) {
  return buildPoDocumentHtml(po, withResolvedSignature(po, options));
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PO_UPLOAD_DIR = path.join(__dirname, '../../uploads/po');

const CHROME_PATHS = {
  win32: [
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : null,
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      : null,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean),
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/lib/chromium/chromium',
  ],
};

function shouldUploadPoPdfToGcs(fileName) {
  const name = String(fileName || '');
  if (!name) return false;
  if (/_preview\.pdf$/i.test(name)) return false;
  if (/^DRAFT[-_]/i.test(name)) return false;
  return true;
}

function ensurePoDir() {
  if (!fs.existsSync(PO_UPLOAD_DIR)) {
    fs.mkdirSync(PO_UPLOAD_DIR, { recursive: true });
  }
}

function resolveBrowserExecutable() {
  const fromEnv = process.env.PUPPETEER_EXECUTABLE_PATH?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }
  const candidates = CHROME_PATHS[os.platform()] || CHROME_PATHS.linux;
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

function puppeteerLaunchArgs() {
  // Do NOT use --single-process / --no-zygote on Cloud Run — they crash Chrome
  // with "Protocol error (Target.setDiscoverTargets): Target closed".
  return [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-sync',
    '--no-first-run',
    '--font-render-hinting=none',
    '--hide-scrollbars',
    '--mute-audio',
  ];
}

async function launchPdfBrowser(executablePath) {
  if (!process.env.HOME) process.env.HOME = '/tmp';
  const opts = {
    executablePath,
    headless: true,
    protocolTimeout: 120000,
    timeout: 60000,
    args: puppeteerLaunchArgs(),
  };
  try {
    return await puppeteer.launch(opts);
  } catch (err) {
    console.warn('Puppeteer launch failed, retrying with minimal args:', err.message);
    return puppeteer.launch({
      ...opts,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
  }
}

const PDF_BROWSER_IDLE_MS = 2 * 60 * 1000;
let sharedPdfBrowser = null;
let pdfBrowserUsers = 0;
let pdfBrowserIdleTimer = null;

async function getSharedPdfBrowser(executablePath) {
  if (!sharedPdfBrowser) {
    const launching = launchPdfBrowser(executablePath);
    sharedPdfBrowser = launching;
    const forget = () => {
      if (sharedPdfBrowser === launching) sharedPdfBrowser = null;
    };
    launching.then((browser) => browser.once('disconnected', forget), forget);
  }
  return sharedPdfBrowser;
}

/**
 * Run PDF work on one shared Chrome. Starting Chrome for every PDF is the slow part,
 * so it stays open between PDFs and closes after two idle minutes.
 */
async function withPdfBrowser(executablePath, work) {
  clearTimeout(pdfBrowserIdleTimer);
  pdfBrowserUsers += 1;
  try {
    const browser = await getSharedPdfBrowser(executablePath);
    try {
      return await work(browser);
    } catch (err) {
      // Chrome died while idle or mid-render: try once more on a new one.
      if (browser.connected) throw err;
      console.warn('PDF browser disconnected, retrying:', err.message);
      return await work(await getSharedPdfBrowser(executablePath));
    }
  } finally {
    pdfBrowserUsers -= 1;
    if (pdfBrowserUsers === 0) {
      clearTimeout(pdfBrowserIdleTimer);
      pdfBrowserIdleTimer = setTimeout(() => {
        const idle = sharedPdfBrowser;
        sharedPdfBrowser = null;
        idle?.then((browser) => browser.close()).catch(() => {});
      }, PDF_BROWSER_IDLE_MS);
      pdfBrowserIdleTimer.unref();
    }
  }
}

function looksLikeHtml(value) {
  return /<[a-z][\s\S]*>/i.test(String(value || '').trim());
}

function looksLikeImageSrc(value) {
  const v = String(value || '').trim();
  return /^data:image\//i.test(v) || /^https?:\/\//i.test(v) || /^\//.test(v);
}

async function inlineImageSrc(src) {
  const s = String(src || '').trim();
  if (!s || s.startsWith('data:')) return s;
  if (!/^https?:\/\//i.test(s) && !s.startsWith('/')) return s;
  try {
    const url = s.startsWith('/')
      ? `${String(process.env.API_PUBLIC_URL || process.env.APP_URL || '').replace(/\/$/, '')}${s}`
      : s;
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return s;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > 1_800_000) return s;
    const mime = (res.headers.get('content-type') || 'image/png').split(';')[0] || 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return s;
  }
}

async function inlineHtmlImages(html) {
  const re = /(<img\b[^>]*\bsrc\s*=\s*)(["'])([^"']+)\2/gi;
  const matches = [...String(html || '').matchAll(re)];
  let out = String(html || '');
  for (const m of matches) {
    const inlined = await inlineImageSrc(m[3]);
    if (inlined !== m[3]) {
      out = out.replace(m[0], `${m[1]}${m[2]}${inlined}${m[2]}`);
    }
  }
  return out;
}

async function inlinePoBranding(po = {}) {
  const next = { ...po };
  const header = String(po.headerLogo || po.header_logo || '');
  const footer = String(po.footerLogo || po.footer_logo || '');
  if (header) {
    next.headerLogo = looksLikeHtml(header)
      ? await inlineHtmlImages(header)
      : await inlineImageSrc(header);
  }
  if (footer) {
    next.footerLogo = looksLikeHtml(footer)
      ? await inlineHtmlImages(footer)
      : await inlineImageSrc(footer);
  }

  // Inline images inside Annexure-I / Terms clause HTML so Puppeteer can measure height.
  if (Array.isArray(po.annexureClauses) && po.annexureClauses.length) {
    next.annexureClauses = [];
    for (const clause of po.annexureClauses) {
      next.annexureClauses.push({
        ...clause,
        termsDescription: await inlineHtmlImages(
          clause.termsDescription || clause.terms_description || ''
        ),
        terms_description: undefined,
      });
    }
  }
  if (Array.isArray(po.termsClauses) && po.termsClauses.length) {
    next.termsClauses = [];
    for (const clause of po.termsClauses) {
      next.termsClauses.push({
        ...clause,
        termsDescription: await inlineHtmlImages(
          clause.termsDescription || clause.terms_description || ''
        ),
        terms_description: undefined,
      });
    }
  }

  const annexureRows = parseAnnexureIi(po.annexureIiRows || po.annexureIiHtml || po.annexure_ii_html || '');
  if (annexureRows.length) {
    const inlined = [];
    for (const row of annexureRows) {
      const images = [];
      for (const img of row.images || []) {
        images.push({
          ...img,
          src: await inlineImageSrc(img.src),
        });
      }
      inlined.push({
        ...row,
        header: await inlineHtmlImages(row.header || ''),
        description: await inlineHtmlImages(row.description || ''),
        images,
      });
    }
    next.annexureIiRows = inlined;
    next.annexureIiHtml = serializeAnnexureIi(inlined);
  }
  return next;
}

function wrapPoHtmlDocument(bodyInner, title, bodyClass) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${title}</title>
<style>${PO_STYLES}</style>
</head>
<body class="${bodyClass}">
${bodyInner}
</body>
</html>`;
}

function priceTableHtml(thead, rowsHtml) {
  return `<div class="table-frame"><table class="price po-table">${thead}<tbody>${rowsHtml}</tbody></table></div>`;
}

function termsTableHtml(thead, rowsHtml) {
  return `<div class="table-frame"><table class="terms terms-compact">${thead}<tbody>${rowsHtml}</tbody></table></div>`;
}

function annexureTableHtml(thead, rowsHtml) {
  return `<div class="table-frame"><table class="terms terms-compact annexure-table">${thead}<tbody>${rowsHtml}</tbody></table></div>`;
}

function pdfPageHtml(parts, contentHtml, pageNo, totalPages, contentMaxPx) {
  const contentStyle =
    contentMaxPx > 0
      ? ` style="height:${contentMaxPx}px;max-height:${contentMaxPx}px;min-height:0"`
      : '';
  return `
<div class="pdf-page" style="--pdf-content-h:${Math.max(0, Number(contentMaxPx) || 920)}px">
  <header class="pdf-header">${parts.headerHtml}</header>
  <main class="pdf-content"${contentStyle}>${contentHtml}</main>
  <footer class="pdf-footer">
    <div class="pdf-footer-brand">${parts.footerHtml}</div>
    <div class="pdf-page-no">Page ${pageNo} of ${totalPages}</div>
  </footer>
</div>`;
}

/** A4 layout regions derived from measured header/footer — hard content boundary. */
function computePageLayout(heights) {
  const mm = (n) => (n * 96) / 25.4;
  const pageH = mm(297);
  const headerH = Math.max(heights.header || 0, mm(18));
  const footerH = Math.max(heights.footer || 0, mm(55));
  const contentPad = mm(4);
  const contentMaxPx = Math.floor(
    Math.max(120, heights.contentArea || pageH - headerH - footerH - contentPad)
  );
  return { pageH, headerH, footerH, contentMaxPx, contentPad };
}

function renderTableBlock(block, parts) {
  const body = block.rows.join('');
  if (block.type === 'price-table') {
    return priceTableHtml(
      block.continued ? parts.priceTheadContinued : parts.priceThead,
      body
    );
  }
  if (block.type === 'terms-table') {
    return termsTableHtml(
      block.continued ? parts.termsTheadContinued : parts.termsThead,
      body
    );
  }
  if (block.type === 'annexure-table') {
    return annexureTableHtml(
      block.continued ? parts.annexureTheadContinued : parts.annexureThead,
      body
    );
  }
  if (block.type === 'annexure-ii-table') {
    return annexureTableHtml(
      block.continued ? parts.annexureIiTheadContinued : parts.annexureIiThead,
      body
    );
  }
  return '';
}

function renderPageBlocks(blocks, parts) {
  return blocks
    .map((block) => {
      if (block.html != null) return block.html;
      return renderTableBlock(block, parts);
    })
    .join('\n');
}

function renderPagesHtml(pages, parts, layout) {
  const total = Math.max(pages.length, 1);
  return pages
    .map((blocks, i) =>
      pdfPageHtml(parts, renderPageBlocks(blocks, parts), i + 1, total, layout.contentMaxPx)
    )
    .join('\n');
}

function pageHasContent(blocks) {
  for (const block of blocks || []) {
    if (block.html != null) {
      const html = String(block.html || '');
      // Drop title-only Annexure-II cards (blank "Continued" heading pages).
      if (isAnnexureIiTitleOnly(html)) continue;
      if (/<img\b/i.test(html) || /<figure\b/i.test(html) || /<table\b/i.test(html)) return true;
      const text = html
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<div class="annexure-ii-title">[\s\S]*?<\/div>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text.length > 2) return true;
    } else if (block.rows?.length) {
      return true;
    }
  }
  return false;
}

/** True when an Annexure-II card has only the section bar (no user heading / body). */
function isAnnexureIiTitleOnly(html) {
  const h = String(html || '');
  if (!/class\s*=\s*["'][^"']*annexure-ii/i.test(h) && !/<div class="annexure-ii"/i.test(h)) {
    return false;
  }
  // User-provided Header must never be treated as empty.
  const headerMatch = h.match(/<div class="annexure-ii-header">([\s\S]*?)<\/div>/i);
  if (headerMatch) {
    const headerText = headerMatch[1]
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (headerText.length > 0) return false;
  }
  const bodyMatch = h.match(/<div class="annexure-ii-body">([\s\S]*?)<\/div>\s*<\/div>\s*$/i);
  const body = bodyMatch ? bodyMatch[1] : h.replace(/<div class="annexure-ii-title">[\s\S]*?<\/div>/gi, '');
  if (/<img\b|<figure\b|<table\b/i.test(body)) return false;
  const text = body
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length < 3;
}

function clonePages(pages) {
  return pages.map((page) =>
    page.map((block) => {
      if (block.html != null) return { ...block };
      return { ...block, rows: [...block.rows] };
    })
  );
}

/**
 * Document section order for PDF packing / overflow repair.
 * Annexure-II must stay before manager sign + vendor acceptance (same page).
 */
const SECTION_ORDER = {
  details: 0,
  'price-table': 1,
  'terms-table': 2,
  'annexure-table': 3,
  'annexure-ii': 4,
  'annexure-ii-table': 4,
  notes: 5,
  ack: 6,
  html: 4,
};

function sectionOrder(type) {
  return SECTION_ORDER[type] ?? 4;
}

function nextPageHasLaterSection(nextPage, unitType) {
  if (!nextPage?.length) return false;
  const unitOrder = sectionOrder(unitType);
  return nextPage.some((block) => sectionOrder(block.type) > unitOrder);
}

/** Editor-row index for Annexure-II (preserves add order across overflow repair). */
export function getAnnexureIiRowIndex(block) {
  if (!block) return null;
  if (block.rowIndex != null && Number.isFinite(Number(block.rowIndex))) {
    return Number(block.rowIndex);
  }
  const fromHtml = String(block.html || '').match(/data-annexure-ii-row\s*=\s*["']?(\d+)/i);
  if (fromHtml) return Number(fromHtml[1]);
  const fromKey = String(block.key || '').match(/annexure-ii-(\d+)/i);
  if (fromKey) return Number(fromKey[1]);
  return null;
}

function withAnnexureIiRowAttr(html, rowIndex) {
  const h = String(html || '');
  if (rowIndex == null || !Number.isFinite(Number(rowIndex))) return h;
  if (/data-annexure-ii-row\s*=/i.test(h)) {
    return h.replace(
      /data-annexure-ii-row\s*=\s*["']?\d+["']?/i,
      `data-annexure-ii-row="${Number(rowIndex)}"`
    );
  }
  return h.replace(
    /<div class="annexure-ii([^"]*)"/i,
    `<div class="annexure-ii$1" data-annexure-ii-row="${Number(rowIndex)}"`
  );
}

function blockLooksLikeAnnexureIi(block) {
  if (!block) return false;
  if (block.type === 'annexure-ii') return true;
  if (block.html != null && /class\s*=\s*["'][^"']*annexure-ii/i.test(String(block.html))) return true;
  return false;
}

/**
 * Hard guarantee: early sections → Annexure-II rows in editor add order
 * (row 0, then row 1, …; titled card then its continuations) → notes+ack (same page).
 * Overflow repair must not leave a later row before an earlier one.
 */
function enforceDocumentSectionOrder(pages) {
  if (!Array.isArray(pages) || !pages.length) return pages;

  const early = [];
  const iiBlocks = [];
  const notes = [];
  const ack = [];

  for (const page of pages) {
    const earlyPage = [];
    for (const block of page || []) {
      const t = block?.type;
      if (blockLooksLikeAnnexureIi(block)) {
        const rowIndex = getAnnexureIiRowIndex(block);
        iiBlocks.push({
          ...block,
          type: 'annexure-ii',
          rowIndex,
          html: withAnnexureIiRowAttr(block.html, rowIndex),
          key: block.key || (rowIndex != null ? `annexure-ii-${rowIndex}` : block.key),
        });
      } else if (t === 'notes') notes.push(block);
      else if (t === 'ack') ack.push(block);
      else earlyPage.push(block);
    }
    if (earlyPage.length && pageHasContent(earlyPage)) early.push(earlyPage);
  }

  // Group by editor row index so first-added stays first even if pages were interleaved.
  const groups = new Map();
  const ungrouped = [];
  for (const block of iiBlocks) {
    const idx = getAnnexureIiRowIndex(block);
    if (idx == null) {
      ungrouped.push(block);
      continue;
    }
    if (!groups.has(idx)) groups.set(idx, []);
    groups.get(idx).push(block);
  }

  const orderedIi = [];
  for (const idx of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(idx);
    // Within a row: titled card(s) first, then continuations (encounter order).
    const titled = [];
    const conts = [];
    for (const block of group) {
      if (/<div class="annexure-ii-title">/i.test(block.html || '')) titled.push(block);
      else conts.push(block);
    }
    orderedIi.push(...titled, ...conts);
  }
  orderedIi.push(...ungrouped);

  const iiPages = [];
  for (const block of orderedIi) {
    if (pageHasContent([block])) iiPages.push([block]);
  }

  const out = [...early, ...iiPages];
  // SCM Manager sign + Vendor Acknowledgment share one page (never split).
  if (notes.length || ack.length) {
    out.push([...notes, ...ack]);
  }

  pages.length = 0;
  for (const page of out) {
    if (pageHasContent(page)) pages.push(page);
  }
  return pages;
}

/** Move the last packable unit off an overflowing page onto the next page. */
function shiftLastUnitFromPage(pages, pageIndex) {
  if (pageIndex < 0 || pageIndex >= pages.length) return false;
  const page = pages[pageIndex];
  if (!page.length) return false;

  const lastBlock = page[page.length - 1];
  let unit;
  const splittingTableRow =
    lastBlock.html == null && lastBlock.rows && lastBlock.rows.length > 1;

  if (splittingTableRow) {
    unit = { type: lastBlock.type, continued: true, rows: [lastBlock.rows.pop()] };
    if (!lastBlock.rows.length) page.pop();
  } else {
    unit = page.pop();
    if (unit.html == null) unit = { ...unit, continued: true };
  }

  const wasAloneAfterPop = page.length === 0;
  if (!page.length) pages.splice(pageIndex, 1);

  const nextIdx = pageIndex >= pages.length ? pages.length : pageIndex + 1;
  if (!pages[nextIdx]) pages.splice(nextIdx, 0, []);
  const nextPage = pages[nextIdx];

  // Never push Annexure-II (or any earlier section) past manager sign / vendor acceptance.
  const unitType = blockLooksLikeAnnexureIi(unit) ? 'annexure-ii' : unit.type;
  if (nextPageHasLaterSection(nextPage, unitType)) {
    pages.splice(nextIdx, 0, [unit]);
    // Alone oversized block stays before notes/ack; caller must split/shrink it next.
    return !wasAloneAfterPop;
  }

  // Do not unshift an Annexure-II card onto a page that already has another II row —
  // that interleaves add-order (first row ends up after later rows).
  if (blockLooksLikeAnnexureIi(unit)) {
    const unitRow = getAnnexureIiRowIndex(unit);
    const nextHasOtherIi = nextPage.some((b) => {
      if (!blockLooksLikeAnnexureIi(b)) return false;
      const otherRow = getAnnexureIiRowIndex(b);
      return unitRow == null || otherRow == null || otherRow !== unitRow;
    });
    if (nextHasOtherIi || nextPageHasLaterSection(nextPage, 'annexure-ii')) {
      pages.splice(nextIdx, 0, [unit]);
      return true;
    }
  }

  if (unit.html != null) {
    nextPage.unshift(unit);
  } else {
    // Alone table row on the last page: open a fresh page for it instead of clipping into the footer.
    if (wasAloneAfterPop && !nextPage.length) {
      nextPage.push(unit);
      return true;
    }
    const nextFirstTable = nextPage.find((b) => b.html == null);
    if (nextFirstTable && nextFirstTable.type !== unit.type) {
      pages.splice(nextIdx, 0, [unit]);
      return true;
    }
    const peer = nextPage.find((b) => b.type === unit.type && b.html == null);
    if (peer) {
      peer.rows.unshift(...unit.rows);
      peer.continued = true;
    } else {
      nextPage.unshift(unit);
    }
  }
  return true;
}

/**
 * Last-resort split: if a single annexure/terms row still overflows (usually text + image),
 * peel the trailing <img>/<figure> onto the next page as a continued row.
 */
function splitTrailingImageFromOverflowRow(pages, pageIndex) {
  if (pageIndex < 0 || pageIndex >= pages.length) return false;
  const page = pages[pageIndex];
  if (!page?.length) return false;

  for (let bi = page.length - 1; bi >= 0; bi -= 1) {
    const block = page[bi];
    if (!block?.rows?.length) continue;
    if (block.type !== 'annexure-table' && block.type !== 'annexure-ii-table' && block.type !== 'terms-table') continue;

    const rowHtml = block.rows[block.rows.length - 1];
    if (!/<img\b/i.test(rowHtml) && !/<figure\b/i.test(rowHtml)) continue;

    const tdMatch = rowHtml.match(/<td>([\s\S]*)<\/td>\s*<\/tr>/i);
    if (!tdMatch) continue;
    const cellHtml = tdMatch[1];
    const imgRe = /(<figure\b[^>]*>[\s\S]*?<\/figure>|<img\b[^>]*\/?>)\s*$/i;
    const imgMatch = cellHtml.match(imgRe);
    if (!imgMatch) continue;

    const before = cellHtml.slice(0, imgMatch.index).trim();
    const imagePart = imgMatch[1];
    if (!before) continue; // image-only row — cannot peel further

    const annexIiIdx = rowHtml.match(/data-annexure-ii="(\d+)"/)?.[1];
    const annexIdx = rowHtml.match(/data-annexure="(\d+)"/)?.[1];
    const termIdx = rowHtml.match(/data-term="(\d+)"/)?.[1];
    const baseId = rowHtml.match(/data-block="([^"]+)"/)?.[1] || 'row';
    const contId = `${baseId}-img`;
    const attr =
      annexIiIdx != null
        ? `data-annexure-ii="${annexIiIdx}"`
        : annexIdx != null
          ? `data-annexure="${annexIdx}"`
          : termIdx != null
            ? `data-term="${termIdx}"`
            : '';

    const isAnnexureCols = block.type === 'annexure-table' || block.type === 'annexure-ii-table';
    const snoTd = isAnnexureCols ? `<td class="sno-col"></td>` : '';
    const headTd = isAnnexureCols
      ? `<td class="head-col"></td>`
      : `<th class="head-col terms-head-continued"></th>`;

    const keptRow = rowHtml.replace(tdMatch[1], before);
    const contRow = `
      <tr class="terms-row terms-row-continued" data-block="${contId}" ${attr}>
        ${snoTd}
        ${headTd}
        <td>${imagePart}</td>
      </tr>`;

    block.rows[block.rows.length - 1] = keptRow;

    const nextIdx = pageIndex + 1;
    if (!pages[nextIdx]) pages.splice(nextIdx, 0, []);
    const nextPage = pages[nextIdx];
    const peer = nextPage.find((b) => b.type === block.type && b.html == null);
    if (peer) {
      peer.rows.unshift(contRow);
      peer.continued = true;
    } else {
      nextPage.unshift({ type: block.type, continued: true, rows: [contRow] });
    }
    return true;
  }
  return false;
}

/**
 * If a tall Annexure-II table overflows, move trailing rows to the next page.
 * Keep as much as possible on the current page to avoid long mostly-blank PDFs.
 */
function splitOverflowingAnnexureIiTable(pages, pageIndex) {
  if (pageIndex < 0 || pageIndex >= pages.length) return false;
  const page = pages[pageIndex];
  if (!page?.length) return false;

  for (let bi = page.length - 1; bi >= 0; bi -= 1) {
    const block = page[bi];
    if (!blockLooksLikeAnnexureIi(block) || block.html == null) continue;
    const html = String(block.html || '');
    if (isAnnexureIiTitleOnly(html) || isAnnexureIiSparse(html)) {
      page.splice(bi, 1);
      if (!page.length) pages.splice(pageIndex, 1);
      return true;
    }

    const tableMatch = html.match(/<table\b[\s\S]*?<\/table>/i);
    if (!tableMatch) continue;

    const tableHtml = tableMatch[0];
    const rowMatches = [...tableHtml.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((m) => m[0]);
    if (rowMatches.length < 5) continue;

    // Keep most rows here; only spill when enough remain for a real next page.
    const keepCount = Math.max(3, Math.ceil(rowMatches.length * 0.78));
    const remaining = rowMatches.length - keepCount;
    if (remaining < 3) return false;

    const headRows = rowMatches.slice(0, keepCount).join('');
    const tailRows = rowMatches.slice(keepCount).join('');
    const openTable = tableHtml.match(/^<table\b[^>]*>/i)?.[0] || '<table class="annexure-ii-table">';
    const keptTable = `${openTable}${headRows}</table>`;
    const contTable = `${openTable}${tailRows}</table>`;

    const alreadyCont =
      /annexure-ii-cont/i.test(html) || !/<div class="annexure-ii-title">/i.test(html);
    const titleMatch = html.match(/<div class="annexure-ii-title">([\s\S]*?)<\/div>/i);
    const titleHtml = alreadyCont
      ? ''
      : titleMatch
        ? titleMatch[0]
        : `<div class="annexure-ii-title">ANNEXURE-II</div>`;
    const headerMatch = html.match(/<div class="annexure-ii-header">[\s\S]*?<\/div>/i);
    const headerHtml = alreadyCont ? '' : headerMatch ? headerMatch[0] : '';
    const before = html.slice(0, tableMatch.index);
    const after = html.slice(tableMatch.index + tableMatch[0].length);
    const beforeBody = before
      .replace(/<div class="annexure-ii[^"]*">/i, '')
      .replace(/<div class="annexure-ii-title">[\s\S]*?<\/div>/i, '')
      .replace(/<div class="annexure-ii-header">[\s\S]*?<\/div>/i, '')
      .replace(/<div class="annexure-ii-body">/i, '')
      .trim();
    const afterBody = after.replace(/<\/div>\s*<\/div>\s*$/i, '').trim();

    const rowIndex = getAnnexureIiRowIndex(block);
    page[bi] = {
      type: 'annexure-ii',
      rowIndex,
      key: rowIndex != null ? `annexure-ii-${rowIndex}` : block.key,
      html: withAnnexureIiRowAttr(
        `
      <div class="annexure-ii${alreadyCont ? ' annexure-ii-cont' : ''}">
        ${titleHtml}
        ${headerHtml}
        <div class="annexure-ii-body">${beforeBody}${keptTable}</div>
      </div>`,
        rowIndex
      ),
    };

    const contHtml = withAnnexureIiRowAttr(
      `
      <div class="annexure-ii annexure-ii-cont">
        <div class="annexure-ii-body">${contTable}${afterBody}</div>
      </div>`,
      rowIndex
    );

    const nextIdx = pageIndex + 1;
    if (!pages[nextIdx]) pages.splice(nextIdx, 0, []);
    const nextPage = pages[nextIdx];
    const nextBusy =
      nextPage.some((b) => {
        if (!blockLooksLikeAnnexureIi(b)) return false;
        const otherRow = getAnnexureIiRowIndex(b);
        return rowIndex == null || otherRow == null || otherRow !== rowIndex;
      }) || nextPageHasLaterSection(nextPage, 'annexure-ii');

    const contBlock = {
      type: 'annexure-ii',
      rowIndex,
      key: rowIndex != null ? `annexure-ii-${rowIndex}` : undefined,
      html: contHtml,
    };
    if (nextBusy) {
      pages.splice(nextIdx, 0, [contBlock]);
    } else {
      nextPage.unshift(contBlock);
    }
    return true;
  }
  return false;
}

/** True when Annexure-II body is empty or only 0–2 tiny table rows (wasteful blank page). */
function isAnnexureIiSparse(html) {
  const h = String(html || '');
  if (!/annexure-ii/i.test(h)) return false;
  // Never treat a card with the user's Header as disposable sparse content.
  if (/<div class="annexure-ii-header">/i.test(h)) {
    const headerMatch = h.match(/<div class="annexure-ii-header">([\s\S]*?)<\/div>/i);
    const headerText = (headerMatch?.[1] || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (headerText) return false;
  }
  if (isAnnexureIiTitleOnly(h)) return true;
  const bodyMatch = h.match(/<div class="annexure-ii-body">([\s\S]*?)<\/div>\s*<\/div>\s*$/i);
  const body = bodyMatch ? bodyMatch[1] : h;
  const rows = [...body.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)];
  const dataRows = rows.filter((m) => !/<th\b/i.test(m[0]));
  if (dataRows.length > 2) return false;
  const text = body
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return dataRows.length <= 2 && text.length < 80;
}

function countAnnexureIiDataRows(html) {
  const rows = [...String(html || '').matchAll(/<tr\b[\s\S]*?<\/tr>/gi)];
  return rows.filter((m) => !/<th\b/i.test(m[0])).length;
}

/**
 * Merge sparse Annexure-II continuation pages into the previous page to cut blank pages.
 */
function mergeSparseAnnexureIiPages(pages) {
  if (!Array.isArray(pages)) return pages;
  for (let i = pages.length - 1; i > 0; i -= 1) {
    const page = pages[i];
    if (!page?.length) continue;
    if (!page.every((b) => blockLooksLikeAnnexureIi(b))) continue;

    const html = page.map((b) => b.html || '').join('');
    if (!isAnnexureIiSparse(html) && countAnnexureIiDataRows(html) > 2) continue;

    const prev = pages[i - 1];
    if (!prev?.length) continue;
    const prevLast = prev[prev.length - 1];
    if (!blockLooksLikeAnnexureIi(prevLast) || prevLast.html == null) continue;
    const prevRow = getAnnexureIiRowIndex(prevLast);
    const pageRow = getAnnexureIiRowIndex(page[0]);
    if (prevRow != null && pageRow != null && prevRow !== pageRow) continue;

    // Append continuation tables into previous annexure body.
    for (const block of page) {
      if (prevRow != null) {
        const blockRow = getAnnexureIiRowIndex(block);
        if (blockRow != null && blockRow !== prevRow) continue;
      }
      const contTable = String(block.html || '').match(/<table\b[\s\S]*?<\/table>/i);
      if (!contTable) continue;
      const contRows = [...contTable[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)]
        .map((m) => m[0])
        .filter((r) => !/<th\b/i.test(r));
      if (!contRows.length) continue;
      prevLast.html = String(prevLast.html).replace(/<\/table>/i, `${contRows.join('')}</table>`);
    }
    pages.splice(i, 1);
  }
  return pages;
}

/**
 * Keep Annexure-II reading order correct on a page:
 * - same-row continuation before that row's titled card can be swapped
 * - never swap a continuation past a *different* editor row's titled card
 * - never strip the user-provided annexure-ii-header
 */
function fixAnnexureIiHeadingOrder(pages) {
  if (!Array.isArray(pages)) return pages;
  for (const page of pages) {
    if (!page?.length) continue;

    // Only swap cont ↔ title when they belong to the same Annexure-II editor row.
    for (let i = 1; i < page.length; i += 1) {
      const prev = page[i - 1];
      const curr = page[i];
      if (!blockLooksLikeAnnexureIi(prev) || !blockLooksLikeAnnexureIi(curr)) continue;
      const prevHasTitle = /<div class="annexure-ii-title">/i.test(prev.html || '');
      const currHasTitle = /<div class="annexure-ii-title">/i.test(curr.html || '');
      if (prevHasTitle || !currHasTitle) continue;
      const prevRow = getAnnexureIiRowIndex(prev);
      const currRow = getAnnexureIiRowIndex(curr);
      if (prevRow != null && currRow != null && prevRow !== currRow) continue;
      page[i - 1] = curr;
      page[i] = prev;
    }

    let sawAnnexureIi = false;
    let sawRowIndex = null;
    for (const block of page) {
      if (!blockLooksLikeAnnexureIi(block) || block.html == null) continue;
      const html = String(block.html);
      const rowIndex = getAnnexureIiRowIndex(block);
      if (
        sawAnnexureIi &&
        sawRowIndex != null &&
        rowIndex === sawRowIndex &&
        /<div class="annexure-ii-title">/i.test(html)
      ) {
        // Strip only the repeated ANNEXURE-II bar — keep user's Header text.
        block.html = html
          .replace(/<div class="annexure-ii-title">[\s\S]*?<\/div>/gi, '')
          .replace(/class="annexure-ii(?![^"]*cont)"/i, 'class="annexure-ii annexure-ii-cont"');
      }
      sawAnnexureIi = true;
      if (rowIndex != null) sawRowIndex = rowIndex;
    }
  }
  return pages;
}

/** Remove blank / sparse Annexure-II pages and empty pages. */
function pruneEmptyPages(pages) {
  if (!Array.isArray(pages)) return pages;
  for (let i = pages.length - 1; i >= 0; i -= 1) {
    const page = pages[i];
    if (!page?.length) {
      pages.splice(i, 1);
      continue;
    }
    for (let bi = page.length - 1; bi >= 0; bi -= 1) {
      const block = page[bi];
      if (block?.html != null && (isAnnexureIiTitleOnly(block.html) || isAnnexureIiSparse(block.html))) {
        // Keep sparse block only if it's the sole content and previous merge failed.
        if (page.length > 1 || isAnnexureIiTitleOnly(block.html)) {
          page.splice(bi, 1);
        }
      }
    }
    if (!page.length || !pageHasContent(page)) pages.splice(i, 1);
  }
  return pages;
}

/** Fit uploaded pictures to the page body. Do not turn them into a short thumbnail. */
function shrinkOverflowImagesOnPage(pages, pageIndex) {
  if (pageIndex < 0 || pageIndex >= pages.length) return false;
  const page = pages[pageIndex];
  if (!page?.length) return false;

  const fitStyle =
    'max-width:100% !important;width:auto !important;height:auto !important;max-height:calc(var(--pdf-content-h, 920px) - 16px) !important;object-fit:contain !important;object-position:top center !important;display:block;';
  let changed = false;
  const shrinkHtml = (html) => {
    let out = String(html || '');
    const before = out;
    out = out.replace(/<img\b([^>]*)>/gi, (_full, attrs) => {
      let a = String(attrs || '');
      if (/\bclass\s*=\s*["'][^"']*(?:header-logo|footer-logo|run-header|run-footer|sig-img)/i.test(a)) {
        return `<img${a}>`;
      }
      if (/max-height\s*:\s*calc\(var\(--pdf-content-h/i.test(a)) return `<img${a}>`;
      a = a.replace(/\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, '');
      a = a.replace(/\s(?:width|height)\s*=\s*["'][^"']*["']/gi, '');
      return `<img${a} style="${fitStyle}">`;
    });
    if (out !== before) changed = true;
    return out;
  };

  for (const block of page) {
    // Annexure II pictures stay at page height. Shrinking them leaves a short, cropped image.
    if (blockLooksLikeAnnexureIi(block) || block.type === 'annexure-ii-table') continue;
    if (block.html != null) {
      block.html = shrinkHtml(block.html);
    } else if (block.rows?.length) {
      block.rows = block.rows.map((row) =>
        /data-annexure-ii=/i.test(row) ? row : shrinkHtml(row)
      );
    }
  }
  return changed;
}

function buildMeasureHtml(parts) {
  const termRows = collectMeasureRows(parts.termRows, parts.termOverflowRows).join('');
  const annexRows = collectMeasureRows(parts.annexureSimpleRows, parts.annexureOverflowRows).join('');
  const annexIiTableRows = collectMeasureRows(parts.annexureIiTableRows, parts.annexureIiOverflowRows).join('');
  const annexIi = (parts.annexureIiBlocks || [])
    .map((block, i) => {
      const html = typeof block === 'string' ? block : block.html;
      const key = typeof block === 'string' ? `annexure-ii-${i}` : block.key || `annexure-ii-${i}`;
      return `<div data-block="${key}">${html}</div>`;
    })
    .join('');

  return wrapPoHtmlDocument(
    `
    <div class="pdf-page pdf-page-measure" style="height:297mm;max-height:297mm;width:210mm;--pdf-content-h:920px">
      <header class="pdf-header" data-block="header">${parts.headerHtml}</header>
      <main class="pdf-content pdf-content-measure" data-block="content-area">
        <div data-block="details">${parts.detailsHtml}</div>
        <div class="table-frame">
          <table class="price po-table" id="measure-price">
            ${parts.priceThead}
            <tbody>
              ${parts.itemRows.join('')}
              ${parts.totalsRows}
            </tbody>
          </table>
        </div>
        ${
          collectMeasureRows(parts.termRows, parts.termOverflowRows).length
            ? `<div class="table-frame"><table class="terms terms-compact po-table" id="measure-terms">${parts.termsThead}<tbody>${termRows}</tbody></table></div>`
            : ''
        }
        ${
          collectMeasureRows(parts.annexureSimpleRows, parts.annexureOverflowRows).length
            ? `<div class="table-frame"><table class="terms annexure-table po-table" id="measure-annexure">${parts.annexureThead}<tbody>${annexRows}</tbody></table></div>`
            : ''
        }
        ${
          annexIiTableRows
            ? `<div class="table-frame"><table class="terms annexure-table po-table" id="measure-annexure-ii">${parts.annexureIiThead}<tbody>${annexIiTableRows}</tbody></table></div>`
            : ''
        }
        ${annexIi}
        <div data-block="notes">${parts.notesHtml}</div>
        <div data-block="ack">${parts.ackHtml}</div>
      </main>
      <footer class="pdf-footer" data-block="footer">
        <div class="pdf-footer-brand">${parts.footerHtml}</div>
        <div class="pdf-page-no">Page 1 of 1</div>
      </footer>
    </div>`,
    'PO measure',
    'po-document po-document-pdf-pages'
  );
}

function heightOf(map, id, fallback = 48) {
  const n = Number(map[id]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Measured row height + small buffer for page packing (collision repair handles overlap). */
function packRowHeight(map, id, fallback = 48, scale = 1) {
  return (heightOf(map, id, fallback) * 1.03 + 4) * scale;
}

function rowBlockId(rowHtml, fallback) {
  return rowHtml.match(/data-block="([^"]+)"/)?.[1] || fallback;
}

/** Unique rows for height measurement (preview rows + expanded pack rows). */
function collectMeasureRows(simpleRows, packRows) {
  const byBlock = new Map();
  for (const row of [...(simpleRows || []), ...(packRows || [])]) {
    const id = rowBlockId(row, '');
    if (id) byBlock.set(id, row);
  }
  return [...byBlock.values()];
}

/** One row per clause; split when a row exceeds one page height, or when it contains images. */
function resolveFlowableRows(simpleRows, overflowRows, heights, contentMaxPx, scale = 1, _attrName = 'data-term') {
  if (!simpleRows?.length) return [];
  const footerSlack = Math.ceil((8 * 96) / 25.4) * scale;
  const maxRowH = (contentMaxPx - footerSlack) * 0.92;
  const out = [];
  for (let i = 0; i < simpleRows.length; i += 1) {
    const simple = simpleRows[i];
    const blockId = rowBlockId(simple, `row-${i}`);
    const rowH = packRowHeight(heights, blockId, 48, scale);
    const idx = simple.match(/data-(?:term|annexure-ii|annexure)="(\d+)"/)?.[1] ?? String(i);
    const rowAttr = simple.includes('data-annexure-ii=')
      ? 'data-annexure-ii'
      : simple.includes('data-annexure=')
        ? 'data-annexure'
        : 'data-term';
    const expanded = (overflowRows || []).filter((r) => r.includes(`${rowAttr}="${idx}"`));
    const hasImage = /<img\b/i.test(simple) || /<figure\b/i.test(simple);
    // Prefer pre-split chunks when images are present or the measured row is tall.
    if (expanded.length > 1 && (hasImage || rowH > maxRowH * 0.55)) {
      out.push(...expanded);
    } else {
      out.push(simple);
    }
  }
  return out;
}

function newTableBlock(type, continued = false) {
  return { type, continued, rows: [] };
}

function packPoPages(parts, heights, scale = 1) {
  const layout = computePageLayout(heights);
  const contentH = layout.contentMaxPx;
  const slack = Math.ceil((8 * 96) / 25.4) * scale;
  const tableGap = Math.ceil((2 * 96) / 25.4);

  const pages = [];
  let current = [];
  let used = 0;

  const flush = () => {
    if (current.length && pageHasContent(current)) pages.push(current);
    current = [];
    used = 0;
  };

  const startNewSection = () => {
    flush();
  };

  const canFit = (extra) => used + extra <= contentH - slack;

  const addHtml = (html, h, forceNew = false, type = 'html') => {
    if (!html || !String(html).trim()) return;
    if (forceNew) startNewSection();
    const need = Math.max(h, 8);
    if (used > 0 && !canFit(need)) flush();
    current.push({ type, html });
    used += need;
  };

  const packTableSection = ({
    rows,
    tableType,
    theadH,
    defaultRowH = 40,
    forceNewSection = true,
  }) => {
    if (!rows.length) return;
    if (forceNewSection) startNewSection();

    let block = null;
    let continued = false;
    used += theadH;

    const ensureBlock = () => {
      if (!block) {
        block = newTableBlock(tableType, continued);
        current.push(block);
      }
    };

    const closeBlock = () => {
      block = null;
      continued = true;
    };

    rows.forEach((rowHtml, i) => {
      const blockId = rowHtml.match(/data-block="([^"]+)"/)?.[1] || `${tableType}-${i}`;
      const rowH = packRowHeight(heights, blockId, defaultRowH, scale);

      if (!canFit(rowH) && block?.rows.length) {
        closeBlock();
        flush();
        used = theadH;
      } else if (!canFit(rowH) && used > theadH) {
        flush();
        used = theadH;
      }

      ensureBlock();
      block.rows.push(rowHtml);
      used += rowH;
    });
  };

  // —— Page 1+: Header + vendor / letterhead details (pad height so address/GST is not clipped) ——
  const detailsMeasured = Number(heights.details) || 0;
  const detailsH = Math.max(
    packRowHeight(heights, 'details', 200, scale),
    detailsMeasured * 1.12 + 20
  );
  addHtml(parts.detailsHtml, detailsH, false, 'details');

  const theadH = heights.priceThead || 52;
  const totalsH = heights.totals || 72;
  let priceBlock = null;
  let priceContinued = false;

  const ensurePriceBlock = () => {
    if (!priceBlock) {
      priceBlock = newTableBlock('price-table', priceContinued);
      current.push(priceBlock);
      used += theadH + tableGap;
    }
  };

  const flushPriceBlock = () => {
    priceBlock = null;
    priceContinued = true;
  };

  const placePriceRow = (rowHtml, rowH) => {
    if (priceBlock && !canFit(rowH)) {
      flushPriceBlock();
      flush();
    } else if (!priceBlock && used > 0 && !canFit(theadH + rowH)) {
      flush();
    }
    ensurePriceBlock();
    priceBlock.rows.push(rowHtml);
    used += rowH;
  };

  parts.itemRows.forEach((_, i) => {
    placePriceRow(parts.itemRows[i], packRowHeight(heights, `item-${i}`, 64, scale));
  });

  if (priceBlock || !pages.length) {
    if (priceBlock && !canFit(totalsH)) {
      flushPriceBlock();
      flush();
    } else if (!priceBlock && used > 0 && !canFit(theadH + totalsH)) {
      flush();
    }
    ensurePriceBlock();
    priceBlock.rows.push(parts.totalsRows);
    used += totalsH;
  }

  const termPackRows =
    (parts.resolvedTermRows?.length ? parts.resolvedTermRows : null) ||
    parts.termRows ||
    parts.termPackRows ||
    [];
  if (termPackRows.length) {
    packTableSection({
      rows: termPackRows,
      tableType: 'terms-table',
      theadH: heights.termsThead || 48,
      defaultRowH: 36,
      forceNewSection: true,
    });
  }

  const annexurePackRows =
    (parts.resolvedAnnexureRows?.length ? parts.resolvedAnnexureRows : null) ||
    parts.annexureSimpleRows ||
    parts.annexureRows ||
    [];
  if (annexurePackRows.length) {
    packTableSection({
      rows: annexurePackRows,
      tableType: 'annexure-table',
      theadH: heights.annexureThead || 48,
      defaultRowH: 36,
      forceNewSection: true,
    });
  }

  const annexureIiPackRows =
    (parts.resolvedAnnexureIiRows?.length ? parts.resolvedAnnexureIiRows : null) ||
    parts.annexureIiTableRows ||
    [];
  if (annexureIiPackRows.length) {
    packTableSection({
      rows: annexureIiPackRows,
      tableType: 'annexure-ii-table',
      theadH: heights.annexureIiThead || heights.annexureThead || 48,
      defaultRowH: 36,
      forceNewSection: true,
    });
  }

  let prevAnnexureIiRow = -1;
  (parts.annexureIiBlocks || []).forEach((block, i) => {
    const html = typeof block === 'string' ? block : block.html;
    const key = typeof block === 'string' ? `annexure-ii-${i}` : block.key || `annexure-ii-${i}`;
    const rowIdx =
      typeof block === 'object' && block.rowIndex != null
        ? Number(block.rowIndex)
        : Number(String(key).match(/^annexure-ii-(\d+)/)?.[1] ?? i);
    // New editor row starts a section; do NOT force a new page for every small leftover.
    const forceNew = i === 0 || rowIdx !== prevAnnexureIiRow;
    prevAnnexureIiRow = rowIdx;
    const estimated = packRowHeight(heights, key, 160, scale);
    if (!html || !String(html).trim()) return;
    if (forceNew) startNewSection();
    const need = Math.max(estimated, 8);
    if (used > 0 && !canFit(need)) flush();
    current.push({
      type: 'annexure-ii',
      html: withAnnexureIiRowAttr(html, rowIdx),
      key,
      rowIndex: rowIdx,
    });
    used += need;
  });

  const notesHtml = String(parts.notesHtml || '').trim();
  const ackHtml = String(parts.ackHtml || '').trim();

  if (notesHtml || ackHtml) {
    // One page: SCM Manager sign + Vendor Acknowledgment (do not separate).
    startNewSection();
    const stacked = `<div class="notes-ack-stack">${notesHtml}${ackHtml}</div>`;
    const combinedH =
      (notesHtml ? packRowHeight(heights, 'notes', 120, scale) : 0) +
      (ackHtml ? packRowHeight(heights, 'ack', 100, scale) : 0) +
      (notesHtml && ackHtml ? 6 : 0);
    addHtml(stacked, combinedH, false, 'notes');
  }

  flush();
  const packed = pages.filter((page) => Array.isArray(page) && pageHasContent(page));
  enforceDocumentSectionOrder(packed);
  fixAnnexureIiHeadingOrder(packed);
  mergeSparseAnnexureIiPages(packed);
  pruneEmptyPages(packed);
  return packed;
}

async function waitForPdfAssets(page) {
  await page.evaluate(async () => {
    const withTimeout = (p, ms) =>
      Promise.race([p, new Promise((resolve) => setTimeout(resolve, ms))]);

    if (document.fonts?.ready) {
      try {
        await withTimeout(document.fonts.ready, 1500);
      } catch {
        /* ignore */
      }
    }
    const imgs = Array.from(document.images || []);
    await withTimeout(
      Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((resolve) => {
                img.onload = img.onerror = () => resolve();
              })
        )
      ),
      4000
    );
  });
}

async function detectFooterCollisions(browser, html, reusePage = null, opts = {}) {
  const checkPage = reusePage || (await browser.newPage());
  const ownsPage = !reusePage;
  const waitAssets = opts.waitAssets !== false;
  if (ownsPage) {
    await checkPage.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1 });
  }
  try {
    await checkPage.setContent(html, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch {
    await checkPage.setContent(html, { waitUntil: 'load', timeout: 60000 });
  }
  await checkPage.emulateMediaType('print');
  if (waitAssets) {
    await waitForPdfAssets(checkPage);
  }

  const collisions = await checkPage.evaluate(() => {
    const tolerance = 3;
    const hits = [];
    document.querySelectorAll('.pdf-page').forEach((pageEl, pageIndex) => {
      const footer = pageEl.querySelector('.pdf-footer');
      const content = pageEl.querySelector('.pdf-content');
      if (!footer || !content) return;

      const footerTop = footer.getBoundingClientRect().top;

      const checkEl = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.height < 1 || rect.width < 1) return;
        if (rect.bottom > footerTop + tolerance) {
          hits.push({
            pageIndex,
            reason: 'footer-overlap',
            block: el.getAttribute('data-block') || el.tagName,
            overflowPx: Math.round(rect.bottom - footerTop),
          });
        }
      };

      content.querySelectorAll('tbody tr[data-block]').forEach(checkEl);
      content.querySelectorAll('.table-frame, .annexure-ii, .special-notes, .ack-block').forEach(checkEl);

      if (content.scrollHeight > content.clientHeight + tolerance) {
        hits.push({
          pageIndex,
          reason: 'content-overflow',
          overflowPx: Math.round(content.scrollHeight - content.clientHeight),
        });
      }
    });
    return hits;
  });
  if (ownsPage) await checkPage.close();
  return { collisions, checkPage: ownsPage ? null : checkPage };
}

async function paginatePoHtml(browser, parts) {
  const measurePage = await browser.newPage();
  let heights;
  try {
    await measurePage.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1 });
    await measurePage.setContent(buildMeasureHtml(parts), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await measurePage.emulateMediaType('print');
    await waitForPdfAssets(measurePage);

    heights = await measurePage.evaluate(() => {
      const h = (sel) => {
        const el = document.querySelector(sel);
        return el ? el.getBoundingClientRect().height : 0;
      };
      const pageEl = document.querySelector('.pdf-page-measure');
      const headerEl = document.querySelector('[data-block="header"]');
      const footerEl = document.querySelector('[data-block="footer"]');
      const contentEl = document.querySelector('[data-block="content-area"]');
      let contentArea = 0;
      if (pageEl && headerEl && footerEl) {
        contentArea = pageEl.clientHeight - headerEl.offsetHeight - footerEl.offsetHeight;
      } else if (contentEl) {
        contentArea = contentEl.clientHeight;
      }
      const map = {
        header: h('[data-block="header"]'),
        footer: h('[data-block="footer"]'),
        contentArea,
        details: h('[data-block="details"]'),
        priceThead: document.querySelector('#measure-price thead')?.getBoundingClientRect().height || 52,
        totals: 0,
        termsThead: document.querySelector('#measure-terms thead')?.getBoundingClientRect().height || 48,
        annexureThead: document.querySelector('#measure-annexure thead')?.getBoundingClientRect().height || 48,
        annexureIiThead: document.querySelector('#measure-annexure-ii thead')?.getBoundingClientRect().height || 48,
        notes: h('[data-block="notes"]'),
        ack: h('[data-block="ack"]'),
      };
      document.querySelectorAll('#measure-price tbody tr[data-block]').forEach((el) => {
        map[el.getAttribute('data-block')] = el.getBoundingClientRect().height;
      });
      const totalRows = document.querySelectorAll('#measure-price tbody tr.total, #measure-price tbody tr.amount-words-row');
      map.totals = Array.from(totalRows).reduce((sum, el) => sum + el.getBoundingClientRect().height, 0);
      document.querySelectorAll('#measure-terms tbody tr').forEach((el) => {
        const block = el.getAttribute('data-block');
        if (block) map[block] = el.getBoundingClientRect().height;
      });
      document.querySelectorAll('#measure-annexure tbody tr').forEach((el) => {
        const block = el.getAttribute('data-block');
        if (block) map[block] = el.getBoundingClientRect().height;
      });
      document.querySelectorAll('#measure-annexure-ii tbody tr').forEach((el) => {
        const block = el.getAttribute('data-block');
        if (block) map[block] = el.getBoundingClientRect().height;
      });
      document.querySelectorAll('[data-block^="annexure-ii-"]').forEach((el) => {
        map[el.getAttribute('data-block')] = el.getBoundingClientRect().height;
      });
      return map;
    });
  } finally {
    await measurePage.close().catch(() => {});
  }

  const layout = computePageLayout(heights);
  const packParts = {
    ...parts,
    resolvedTermRows: resolveFlowableRows(
      parts.termPackRows || parts.termRows,
      parts.termOverflowRows,
      heights,
      layout.contentMaxPx,
      1,
      'data-term'
    ),
    resolvedAnnexureRows: resolveFlowableRows(
      parts.annexureRows || parts.annexureSimpleRows,
      parts.annexureOverflowRows,
      heights,
      layout.contentMaxPx,
      1,
      'data-annexure'
    ),
    resolvedAnnexureIiRows: resolveFlowableRows(
      parts.annexureIiTableRows,
      parts.annexureIiOverflowRows,
      heights,
      layout.contentMaxPx,
      1,
      'data-annexure-ii'
    ),
  };

  const checkPage = await browser.newPage();
  await checkPage.setViewport({ width: 794, height: 1123, deviceScaleFactor: 1 });

  let packScale = 1.0;
  let pages = [];
  const maxAttempts = 2;
  const maxRepairs = 8;
  let assetsReady = false;

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      pages = clonePages(packPoPages(packParts, heights, packScale));

      for (let repair = 0; repair < maxRepairs; repair += 1) {
        const draftHtml = wrapPoHtmlDocument(
          renderPagesHtml(pages, parts, layout),
          `${parts.docLabel} - ${parts.poNumber}`,
          'po-document po-document-pdf-pages'
        );
        // Wait for images only on the first collision check (major PDF speed win).
        const { collisions } = await detectFooterCollisions(browser, draftHtml, checkPage, {
          waitAssets: !assetsReady,
        });
        assetsReady = true;
        if (!collisions.length) break;

        const worstPage = collisions.reduce(
          (max, c) => (c.pageIndex > max ? c.pageIndex : max),
          collisions[0].pageIndex
        );
        if (!shiftLastUnitFromPage(pages, worstPage)) {
          if (!splitTrailingImageFromOverflowRow(pages, worstPage)) {
            if (!splitOverflowingAnnexureIiTable(pages, worstPage)) {
              if (!shrinkOverflowImagesOnPage(pages, worstPage)) {
                break;
              }
            }
          }
        }
        enforceDocumentSectionOrder(pages);
        fixAnnexureIiHeadingOrder(pages);
        mergeSparseAnnexureIiPages(pages);
        pruneEmptyPages(pages);
      }

      enforceDocumentSectionOrder(pages);
      fixAnnexureIiHeadingOrder(pages);
      mergeSparseAnnexureIiPages(pages);
      pruneEmptyPages(pages);
      const pagesHtml = renderPagesHtml(pages, parts, layout);
      const draftHtml = wrapPoHtmlDocument(
        pagesHtml,
        `${parts.docLabel} - ${parts.poNumber}`,
        'po-document po-document-pdf-pages'
      );
      const { collisions: remaining } = await detectFooterCollisions(browser, draftHtml, checkPage, {
        waitAssets: false,
      });
      if (!remaining.length) {
        return draftHtml;
      }
      packScale += 0.12;
    }
  } finally {
    await checkPage.close();
  }

  return wrapPoHtmlDocument(
    renderPagesHtml(pages, parts, layout),
    `${parts.docLabel} - ${parts.poNumber}`,
    'po-document po-document-pdf-pages'
  );
}

/**
 * Convert already-paginated PO HTML → A4 PDF.
 * Header/footer live inside each .pdf-page (reserved bands).
 */
export async function htmlToPdf(html, filePath) {
  const executablePath = resolveBrowserExecutable();
  if (!executablePath) {
    throw new Error(
      'Chrome/Edge not found for PDF generation. Install Google Chrome or set PUPPETEER_EXECUTABLE_PATH.'
    );
  }

  const browser = await launchPdfBrowser(executablePath);

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 2 });
    try {
      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch {
      await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    }
    await page.emulateMediaType('print');
    await waitForPdfAssets(page);

    await page.pdf({
      path: filePath,
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
      displayHeaderFooter: false,
    });
  } finally {
    await browser.close();
  }
}

/** Changes whenever the layout code changes, so a new release never reuses an old layout. */
const PDF_LAYOUT_VERSION = crypto
  .createHash('sha256')
  .update(fs.readFileSync(fileURLToPath(import.meta.url)))
  .digest('hex');

/** Same hash = same document content, styles and layout code. */
function pdfRenderHash(parts) {
  return crypto
    .createHash('sha256')
    .update(PDF_LAYOUT_VERSION)
    .update(PO_STYLES)
    .update(JSON.stringify(parts))
    .digest('hex');
}

const renderHashPath = (filePath) => `${filePath}.hash`;

function readRenderHash(filePath) {
  try {
    return JSON.parse(fs.readFileSync(renderHashPath(filePath), 'utf8'));
  } catch {
    return null;
  }
}

function writeRenderHash(filePath, hash, uploaded) {
  try {
    fs.writeFileSync(renderHashPath(filePath), JSON.stringify({ hash, uploaded }), 'utf8');
  } catch {
    // Never leave an older hash beside a newer PDF.
    fs.rmSync(renderHashPath(filePath), { force: true });
  }
}

/** Put an identical, already rendered PDF at filePath. False when it must be rendered. */
async function reuseRenderedPdf(filePath, gcsKey, hash) {
  const saved = readRenderHash(filePath);
  if (saved?.hash === hash && (saved.uploaded || !gcsKey) && looksLikePdfFile(filePath)) return true;
  if (!gcsKey) return false;
  const buf = await downloadFromGcsIfRenderHash(gcsKey, hash);
  if (!buf?.length) return false;
  try {
    fs.writeFileSync(filePath, buf);
  } catch {
    return false;
  }
  if (!looksLikePdfFile(filePath)) return false;
  writeRenderHash(filePath, hash, true);
  return true;
}

/** Renders in progress, so two requests for the same PDF share one render. */
const pdfRendersInFlight = new Map();

export async function generatePoPdf(po, options = {}) {
  ensurePoDir();
  let poForPdf = po;
  try {
    const { overlayVendorMasterOnPo } = await import('./poService.js');
    if (typeof overlayVendorMasterOnPo === 'function') {
      poForPdf = await overlayVendorMasterOnPo(po);
    }
  } catch {
    poForPdf = po;
  }
  poForPdf = await attachRequesterPoSigner(poForPdf);
  options = await withResolvedSignatureAsync(poForPdf, options);
  const poNumber = String(poForPdf.poNumber || poForPdf.po_number || '').trim() || 'PO';
  const safePoNumber = poNumber.replace(/[^\w.-]+/g, '_').replace(/_+/g, '_') || 'PO';
  const branded = await inlinePoBranding({ ...poForPdf, poNumber });
  // Sanitize always — callers often pass `${po.poNumber}_draft.pdf` which breaks on /R1 etc.
  let baseName = String(
    options.fileName || `${safePoNumber}_${options.signed ? 'signed' : 'draft'}`
  ).trim();
  baseName = path.basename(baseName).replace(/[^\w.-]+/g, '_').replace(/_+/g, '_');
  if (!baseName || baseName === '.' || baseName === '..' || baseName === '.pdf') {
    baseName = `${safePoNumber}_${options.signed ? 'signed' : 'draft'}`;
  }
  const fileName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
  const htmlFileName = fileName.replace(/\.pdf$/i, '.html');
  const filePath = path.join(PO_UPLOAD_DIR, fileName);
  const htmlPath = path.join(PO_UPLOAD_DIR, htmlFileName);

  const executablePath = resolveBrowserExecutable();
  if (!executablePath) {
    const html = buildPoHtml(branded, { ...options, forPdf: false });
    fs.writeFileSync(htmlPath, html, 'utf8');
    return {
      filePath: htmlPath,
      fileName: htmlFileName,
      htmlFileName,
      htmlPath,
      htmlOnly: true,
      pdfError: 'Chrome/Edge not found',
    };
  }

  const parts = buildPoPdfParts(branded, options);
  const hash = pdfRenderHash(parts);
  const skipGcs =
    options.skipGcs === true || !shouldUploadPoPdfToGcs(fileName) || /^DRAFT[-_]/i.test(poNumber);
  const gcsKey = gcsEnabled() && !skipGcs ? `purchase-orders/${fileName}` : null;

  const render = async () => {
    if (await reuseRenderedPdf(filePath, gcsKey, hash)) return;
    const pdf = await withPdfBrowser(executablePath, async (browser) => {
      const html = await paginatePoHtml(browser, parts);
      fs.writeFileSync(htmlPath, html, 'utf8');
      const page = await browser.newPage();
      try {
        await page.setViewport({ width: 794, height: 1123, deviceScaleFactor: 2 });
        try {
          await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 60000 });
        } catch {
          await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
        }
        await page.emulateMediaType('print');
        await waitForPdfAssets(page);
        return Buffer.from(await page.pdf({
          format: 'A4',
          printBackground: true,
          preferCSSPageSize: true,
          margin: { top: '0', right: '0', bottom: '0', left: '0' },
          displayHeaderFooter: false,
        }));
      } finally {
        await page.close().catch(() => {});
      }
    });
    // File and hash are written together, so an overlapping render of the same PO cannot mix them.
    fs.writeFileSync(filePath, pdf);
    writeRenderHash(filePath, hash, false);
    if (gcsKey) {
      await awaitGcsUpload(gcsKey, pdf, 'application/pdf', { renderHash: hash });
      if (readRenderHash(filePath)?.hash === hash) writeRenderHash(filePath, hash, true);
    }
  };

  const inFlightKey = `${filePath}|${hash}|${gcsKey || ''}`;
  try {
    let running = pdfRendersInFlight.get(inFlightKey);
    if (!running) {
      running = render().finally(() => pdfRendersInFlight.delete(inFlightKey));
      pdfRendersInFlight.set(inFlightKey, running);
    }
    await running;
    return { filePath, fileName, htmlFileName, htmlPath };
  } catch (err) {
    console.warn('HTML-to-PDF failed, HTML document saved:', err.message);
    if (!fs.existsSync(htmlPath)) {
      fs.writeFileSync(htmlPath, buildPoHtml(branded, { ...options, forPdf: false }), 'utf8');
    }
    return {
      filePath: htmlPath,
      fileName: htmlFileName,
      htmlFileName,
      htmlPath,
      htmlOnly: true,
      pdfError: err.message,
    };
  }
}

export async function resolvePoDocumentPath(po) {
  const fileName = po.signedPdfPath || po.pdfPath;
  if (!fileName) throw new Error('Document not generated');
  const baseName = path.basename(fileName);
  const fullPath = path.join(PO_UPLOAD_DIR, baseName);
  if (fs.existsSync(fullPath)) {
    const isHtml = fullPath.toLowerCase().endsWith('.html');
    return { fullPath, fileName: baseName, isHtml };
  }
  const htmlName = baseName.replace(/\.pdf$/i, '.html');
  const htmlPath = path.join(PO_UPLOAD_DIR, htmlName);
  if (fs.existsSync(htmlPath)) {
    return { fullPath: htmlPath, fileName: htmlName, isHtml: true };
  }
  // GCS fallback for new uploads
  if (gcsEnabled()) {
    const buf = await downloadFromGcs(`purchase-orders/${baseName}`);
    if (buf?.length) return { fullPath: null, fileName: baseName, isHtml: false, buffer: buf };
  }
  throw new Error('PO document file not found');
}

function looksLikePdfFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(5);
    fs.readSync(fd, buf, 0, 5, 0);
    fs.closeSync(fd);
    return buf.toString('utf8') === '%PDF-';
  } catch {
    return false;
  }
}

/** True when stored PDF filename still reflects the current PO/WO number. */
function pdfFileMatchesPoNumber(fileName, poNumber) {
  const n = String(poNumber || '').trim();
  if (!n) return true;
  const base = path.basename(String(fileName || ''));
  if (!base) return false;
  if (base.toUpperCase().startsWith('DRAFT-') && !n.toUpperCase().startsWith('DRAFT-')) {
    return false;
  }
  const safe = n.replace(/[^\w.-]+/g, '_');
  return base.includes(n) || base.startsWith(safe);
}

/** Statuses after SCM Manager sign and buyer final verify — the signed PDF stays fixed. */
const SIGNED_PDF_FROZEN_STATUSES = new Set([
  'approved',
  'sent_to_vendor',
  'awaiting_grn',
  'grn_completed',
  'invoice_entry',
  'pending_accounts_approval',
  'approved_for_payment',
  'paid',
]);

function isSignedPdfFrozen(po, isSigned) {
  if (!isSigned) return false;
  const status = String(po.statusRaw || po.status || '').trim().toLowerCase();
  return SIGNED_PDF_FROZEN_STATUSES.has(status);
}

/**
 * Ensure a real PDF file exists for the PO.
 * After buyer final verify, the stored signed PDF is served as-is.
 * Until then, View PDF rebuilds the file whenever the PO content changed.
 */
export async function ensurePoPdf(po, options = {}) {
  const isSigned = Boolean(po.signedPdfPath || po.signatureImagePath || options.signed);
  const pdfFrozen = isSignedPdfFrozen(po, isSigned);
  const poNumber = String(po.poNumber || po.po_number || '').trim() || `PO-${po.id || 'draft'}`;
  const safePoNumber = poNumber.replace(/[^\w.-]+/g, '_').replace(/_+/g, '_');
  const preferredName =
    options.fileName ||
    (isSigned ? po.signedPdfPath : null) ||
    po.pdfPath ||
    `${safePoNumber}_${isSigned ? 'signed' : 'draft'}.pdf`;
  let pdfName = String(preferredName).replace(/\.html$/i, '.pdf');

  // Always store/serve under the current PO number so SCM Manager View PDF is not a stale DRAFT file.
  if (!pdfFileMatchesPoNumber(pdfName, poNumber)) {
    pdfName = `${safePoNumber}_${isSigned ? 'signed' : 'draft'}.pdf`;
  }

  const pdfPath = path.join(PO_UPLOAD_DIR, path.basename(pdfName));
  const gcsKey = `purchase-orders/${path.basename(pdfName)}`;

  const nameMismatch = !pdfFileMatchesPoNumber(pdfName, poNumber);
  // In-progress POs always go through generatePoPdf, which renders again when the content changed.
  // A signed PDF after buyer final verify stays as stored.
  const canReuse = options.forceRegenerate || !pdfFrozen ? false : !nameMismatch;

  if (fs.existsSync(pdfPath) && looksLikePdfFile(pdfPath) && canReuse) {
    return { fullPath: pdfPath, fileName: path.basename(pdfName), isHtml: false };
  }

  if (canReuse && gcsEnabled() && !fs.existsSync(pdfPath)) {
    const buf = await downloadFromGcs(gcsKey);
    if (buf?.length) {
      try {
        ensurePoDir();
        fs.writeFileSync(pdfPath, buf);
      } catch {
        /* ephemeral disk may be read-only; still return buffer */
      }
      return {
        fullPath: fs.existsSync(pdfPath) ? pdfPath : null,
        fileName: path.basename(pdfName),
        isHtml: false,
        buffer: buf,
      };
    }
  }

  const signature =
    options.signature ||
    (isSigned ? await buildSignatureRenderOptionsAsync(po) : undefined);

  const generated = await generatePoPdf(
    { ...po, poNumber },
    {
      ...options,
      fileName: path.basename(pdfName),
      signed: isSigned,
      signature,
    }
  );

  if (generated.htmlOnly || !looksLikePdfFile(generated.filePath)) {
    throw new Error(
      generated.htmlOnly
        ? 'PDF engine unavailable (Chrome/Edge). Install Chrome or set PUPPETEER_EXECUTABLE_PATH.'
        : 'Generated file is not a valid PDF'
    );
  }

  return { fullPath: generated.filePath, fileName: generated.fileName, isHtml: false };
}

/** Generate a one-off PDF buffer/file for live preview (does not require saved PO). */
export async function renderPoPdfToFile(po, fileName = 'PO_preview.pdf') {
  const result = await generatePoPdf(po, { fileName });
  if (result.htmlOnly || !looksLikePdfFile(result.filePath)) {
    const detail = result.pdfError ? ` (${result.pdfError})` : '';
    throw new Error(
      result.htmlOnly
        ? `Could not generate PDF. Install Google Chrome / Microsoft Edge, or set PUPPETEER_EXECUTABLE_PATH.${detail}`
        : 'Generated file is not a valid PDF'
    );
  }
  return result;
}
