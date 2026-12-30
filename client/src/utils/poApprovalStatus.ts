/** PO still needs a sign / approve action. Shared by the PO Approval page and its sidebar badge. */
export function isAwaitingPoApproval(status?: string | null): boolean {
  const s = String(status || '');
  return (
    s === 'Pending SCM Manager Sign' ||
    s === 'Pending Approval' ||
    s === 'pending_approval' ||
    s === 'Sign & Upload'
  );
}
