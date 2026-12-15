/**
 * Loader hooks for scripts/seed-p2p-flow.js.
 * The seed runs the real app code, but email and Google Cloud upload are replaced
 * by quiet stand-ins, so seeding sends no mail and uploads nothing.
 */
import fs from 'fs';
import { fileURLToPath } from 'url';

const OFFLINE = [/\/src\/services\/emailService\.js$/, /\/src\/services\/gcsStorage\.js$/];

function standIn(source) {
  const asyncNames = new Set([...source.matchAll(/^export async function (\w+)/gm)].map((m) => m[1]));
  const names = new Set([
    ...[...source.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]),
    ...[...source.matchAll(/^export (?:const|let) (\w+)/gm)].map((m) => m[1]),
  ]);
  for (const group of source.matchAll(/^export \{([^}]*)\}/gm)) {
    for (const part of group[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) names.add(name);
    }
  }
  const body = (name) => {
    if (/^(is|use)|nabled/.test(name)) return 'return false;';
    if (asyncNames.has(name) || /^(send|upload|ping|test|delete|download|queue|log|await|list|find)/.test(name)) {
      return 'return Promise.resolve(null);';
    }
    return 'return null;';
  };
  let out = [...names].map((n) => `export const ${n} = (..._args) => { ${body(n)} };`).join('\n');
  if (/^export default/m.test(source)) out += '\nexport default {};';
  return out;
}

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && OFFLINE.some((re) => re.test(url))) {
    const source = fs.readFileSync(fileURLToPath(url), 'utf8');
    return { format: 'module', source: standIn(source), shortCircuit: true };
  }
  return nextLoad(url, context);
}
