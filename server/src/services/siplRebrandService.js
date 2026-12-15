import pool from '../config/db.js';
import { getSiplLogoDataUrl, rebrandText } from '../utils/siplBrand.js';

const SKIP_COLUMNS = new Set(['password_hash', 'password', 'token', 'refresh_token']);

function quoteId(name) {
  return '`' + String(name).replace(/`/g, '') + '`';
}

export async function rebrandStoredCompanyData() {
  const logo = getSiplLogoDataUrl();
  const [tables] = await pool.query('SHOW TABLES');
  const tableKey = tables[0] ? Object.keys(tables[0])[0] : null;
  if (!tableKey) return { updated: 0 };

  let updated = 0;
  for (const tableRow of tables) {
    const table = tableRow[tableKey];
    const [cols] = await pool.query(`SHOW COLUMNS FROM ${quoteId(table)}`);
    const [pkRows] = await pool.query(`SHOW KEYS FROM ${quoteId(table)} WHERE Key_name = 'PRIMARY'`);
    const pk = pkRows[0]?.Column_name;
    if (!pk) continue;

    for (const col of cols) {
      const field = col.Field;
      const type = String(col.Type || '');
      if (SKIP_COLUMNS.has(field)) continue;
      if (!/(char|text|json|enum)/i.test(type)) continue;

      if (/header_logo/i.test(field)) {
        const [result] = await pool.query(
          `UPDATE ${quoteId(table)} SET ${quoteId(field)} = ? WHERE ${quoteId(field)} IS NOT NULL AND ${quoteId(field)} <> ''`,
          [logo]
        );
        updated += result.affectedRows || 0;
      }

      const [rows] = await pool.query(
        `SELECT ${quoteId(pk)} AS id, ${quoteId(field)} AS value
         FROM ${quoteId(table)}
         WHERE LOWER(CAST(${quoteId(field)} AS CHAR)) LIKE '%refex%'`
      );

      for (const row of rows) {
        const raw = row.value == null ? '' : String(row.value);
        const next = rebrandText(raw);
        if (next === raw) continue;
        try {
          await pool.query(
            `UPDATE ${quoteId(table)} SET ${quoteId(field)} = ? WHERE ${quoteId(pk)} = ?`,
            [next, row.id]
          );
          updated += 1;
        } catch (err) {
          console.warn(`SIPL rebrand skipped ${table}.${field}#${row.id}:`, err.message);
        }
      }
    }
  }

  console.log(`SIPL rebrand updated ${updated} stored values`);
  return { updated };
}
