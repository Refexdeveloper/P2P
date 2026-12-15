import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PATH = path.resolve(__dirname, '../../assets/sipl-logo.png');

export const SIPL_LOGO_URL =
  'https://sarojiniinteriors.com/wp-content/uploads/2024/09/Sarojini-interiors-logo-v2.png';

let cachedLogoDataUrl = '';

export const SIPL_EMAIL_LOGO_CID = 'sipl-logo';

export function getSiplLogoAttachment() {
  return {
    filename: 'sipl-logo.png',
    path: LOGO_PATH,
    cid: SIPL_EMAIL_LOGO_CID,
    contentDisposition: 'inline',
    contentType: 'image/png',
  };
}

export function getSiplLogoDataUrl() {
  if (cachedLogoDataUrl) return cachedLogoDataUrl;
  try {
    const buf = fs.readFileSync(LOGO_PATH);
    cachedLogoDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    cachedLogoDataUrl = SIPL_LOGO_URL;
  }
  return cachedLogoDataUrl;
}

export function rebrandEmail(email) {
  return String(email || '')
    .replace(/@refex\.co\.in/gi, '@sipl.local')
    .replace(/@refexfleet\.com/gi, '@siplfleet.local')
    .replace(/@refexgroup\.com/gi, '@siplgroup.local')
    .replace(/@refexls\.com/gi, '@siplls.local');
}

export function rebrandText(value) {
  if (typeof value !== 'string' || !/refex/i.test(value)) return value;
  if (/^data:image\//i.test(value)) return value;
  const held = [];
  const protectedValue = rebrandEmail(value).replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
    if (!/refex/i.test(url)) return url;
    held.push(url);
    return `%%SIPLURL${held.length - 1}%%`;
  });
  const rewritten = protectedValue.replace(/refexone/gi, 'SIPL').replace(/refex/gi, 'SIPL');
  return rewritten.replace(/%%SIPLURL(\d+)%%/g, (_, index) => held[Number(index)] || '');
}

export function scrubRefexMentions(value, depth = 0) {
  if (depth > 14 || value == null) return value;
  if (typeof value === 'string') return rebrandText(value);
  if (Array.isArray(value)) return value.map((item) => scrubRefexMentions(item, depth + 1));
  if (typeof value === 'object') {
    if (value instanceof Date || Buffer.isBuffer(value)) return value;
    const out = Array.isArray(value) ? [] : {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = scrubRefexMentions(item, depth + 1);
    }
    return out;
  }
  return value;
}
