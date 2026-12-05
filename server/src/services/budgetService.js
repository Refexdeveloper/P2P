import pool from '../config/db.js';

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Department budget gate for PR / PO approvals (RMC).
 * Uses departments.budget_allocated / budget_utilized.
 * Soft-pass when department has no allocated budget (0) so legacy depts keep working.
 */
export async function assertDepartmentBudget(departmentId, amount, db = pool) {
  const deptId = Number(departmentId) || 0;
  const delta = roundMoney(amount);
  if (!deptId || !(delta > 0)) return { skipped: true };

  const [rows] = await db.query(
    `SELECT id, name, budget_allocated, budget_utilized
     FROM departments WHERE id = ? FOR UPDATE`,
    [deptId]
  );
  if (!rows.length) {
    throw new Error('Department not found for budget check');
  }
  const allocated = roundMoney(rows[0].budget_allocated);
  if (allocated <= 0) {
    return { skipped: true, departmentId: deptId, departmentName: rows[0].name };
  }
  const utilized = roundMoney(rows[0].budget_utilized);
  const available = roundMoney(allocated - utilized);
  if (delta - available > 0.5) {
    throw new Error(
      `Department budget exceeded for "${rows[0].name}": need ₹${delta.toFixed(2)}, available ₹${Math.max(0, available).toFixed(2)} (allocated ₹${allocated.toFixed(2)}, utilized ₹${utilized.toFixed(2)}).`
    );
  }
  return {
    skipped: false,
    departmentId: deptId,
    departmentName: rows[0].name,
    allocated,
    utilized,
    available,
    amount: delta,
  };
}

export async function commitDepartmentBudget(departmentId, amount, db = pool) {
  const deptId = Number(departmentId) || 0;
  const delta = roundMoney(amount);
  if (!deptId || !(delta > 0)) return;
  await assertDepartmentBudget(deptId, delta, db);
  await db.query(
    `UPDATE departments
     SET budget_utilized = ROUND(COALESCE(budget_utilized, 0) + ?, 2)
     WHERE id = ?`,
    [delta, deptId]
  );
}

export async function releaseDepartmentBudget(departmentId, amount, db = pool) {
  const deptId = Number(departmentId) || 0;
  const delta = roundMoney(amount);
  if (!deptId || !(delta > 0)) return;
  await db.query(
    `UPDATE departments
     SET budget_utilized = GREATEST(0, ROUND(COALESCE(budget_utilized, 0) - ?, 2))
     WHERE id = ?`,
    [delta, deptId]
  );
}
