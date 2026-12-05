import { useState, useEffect, useCallback, useMemo } from 'react';
import DashboardLayout from '../../../components/feature/DashboardLayout';
import { adminApi, AdminUserRecord, AdminRoleRecord, NavItem, masterApi } from '../../../services/api';
import { useAuth } from '../../../contexts/AuthContext';
import { formatRoleDisplayName, getUserDesignation } from '../../../utils/roleDisplay';

const ROLE_NAV_WHITELIST: Record<string, string[]> = {
  CFO: ['nav.cfo_insights', 'nav.cfo_dashboard', 'nav.tasks'],
};

const ROLES_SHOW_REQUESTER_MENUS = new Set(['Requester', 'HOD Approver', 'PR Manager']);

function displayPersonName(name: string) {
  return String(name || '')
    .trim()
    .replace(/[A-Za-z]+/g, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
}

export default function UserPermissionsPage() {
  const { refreshUser, loginAs, user: currentUser } = useAuth();
  const [loggingInId, setLoggingInId] = useState<number | null>(null);
  const [users, setUsers] = useState<AdminUserRecord[]>([]);
  const [catalog, setCatalog] = useState<NavItem[]>([]);
  const [roles, setRoles] = useState<AdminRoleRecord[]>([]);
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null);
  const [selectedRole, setSelectedRole] = useState('');
  const [selectedPerms, setSelectedPerms] = useState<string[]>([]);
  const [selectedEntityId, setSelectedEntityId] = useState<number | ''>('');
  const [entityOptions, setEntityOptions] = useState<Array<{ id: number; name: string; code: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetConfirmText, setResetConfirmText] = useState('');
  const [resetting, setResetting] = useState(false);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 50;
  const [toast, setToast] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  const load = useCallback(async () => {
    try {
      const [usersRes, permRes, rolesRes, entitiesRes] = await Promise.all([
        adminApi.listUsers(),
        adminApi.listPermissions(),
        adminApi.listRoles(),
        masterApi.listEntities({ status: 'active', pageSize: 500 }).catch(() => ({ data: [] })),
      ]);
      setUsers(usersRes.data);
      setCatalog(permRes.data);
      setRoles(rolesRes.data);
      setEntityOptions(
        (entitiesRes.data || []).map((e) => ({
          id: Number(e.id),
          name: String(e.name || ''),
          code: String(e.code || ''),
        }))
      );
    } catch {
      setUsers([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const selectedUser = users.find((u) => u.id === selectedUserId) || null;

  useEffect(() => {
    if (selectedUser) {
      setSelectedRole(selectedUser.role);
      setSelectedPerms([...selectedUser.permissions]);
      setSelectedEntityId(selectedUser.entityId ? Number(selectedUser.entityId) : '');
    }
  }, [selectedUser]);

  const showToast = (text: string, type: 'success' | 'error') => {
    setToast({ text, type });
    setTimeout(() => setToast(null), 3500);
  };

  const filteredUsers = useMemo(() => {
    let list = users;
    if (roleFilter) {
      list = list.filter((u) => u.role === roleFilter);
    }
    if (!search.trim()) return list;
    const q = search.toLowerCase();
    return list.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q)
    );
  }, [users, search, roleFilter]);

  useEffect(() => {
    setPage(1);
  }, [search, roleFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredUsers.length / pageSize));
  const pagedUsers = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredUsers.slice(start, start + pageSize);
  }, [filteredUsers, page, pageSize]);

  const groupedCatalog = useMemo(() => {
    const groups: Record<string, NavItem[]> = {};
    for (const item of catalog) {
      const g = item.group || 'Other';
      if (!groups[g]) groups[g] = [];
      groups[g].push(item);
    }
    return groups;
  }, [catalog]);

  const visibleGroupedCatalog = useMemo(() => {
    const allowed = ROLE_NAV_WHITELIST[selectedRole];
    if (!allowed) {
      const out: Record<string, NavItem[]> = {};
      for (const [group, items] of Object.entries(groupedCatalog)) {
        if (group === 'Requester' && !ROLES_SHOW_REQUESTER_MENUS.has(selectedRole)) continue;
        if (group === 'Admin' && selectedRole !== 'Super Admin') continue;
        out[group] = items;
      }
      return out;
    }
    const allowSet = new Set(allowed);
    const out: Record<string, NavItem[]> = {};
    for (const [group, items] of Object.entries(groupedCatalog)) {
      const filtered = items.filter((i) => allowSet.has(i.code));
      if (!filtered.length) continue;
      out[group] = filtered;
    }
    return out;
  }, [groupedCatalog, selectedRole]);

  const roleChanged = selectedUser ? selectedRole !== selectedUser.role : false;
  const permsChanged = selectedUser
    ? JSON.stringify([...selectedPerms].sort()) !== JSON.stringify([...selectedUser.permissions].sort())
    : false;
  const entityChanged = selectedUser
    ? (selectedEntityId || null) !== (selectedUser.entityId || null)
    : false;
  const hasChanges = roleChanged || permsChanged || entityChanged;

  const togglePerm = (code: string) => {
    setSelectedPerms((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const applyRoleDefaults = () => {
    const roleEntry = roles.find((r) => r.role === selectedRole);
    if (roleEntry) {
      setSelectedPerms([...roleEntry.defaultPermissions]);
      showToast(`Applied default menus for ${selectedRole}`, 'success');
    }
  };

  const handleSyncFromRefexOne = async () => {
    setSyncing(true);
    try {
      const res = await adminApi.syncUsers();
      setUsers(res.data);
      showToast(res.message, 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to sync users from RefexOne', 'error');
    } finally {
      setSyncing(false);
    }
  };

  const handleResetData = async () => {
    if (resetConfirmText.trim().toUpperCase() !== 'RESET') {
      showToast('Type RESET to confirm', 'error');
      return;
    }
    setResetting(true);
    try {
      const res = await adminApi.resetData('RESET');
      showToast(res.message || 'All data reset successfully', 'success');
      setShowResetModal(false);
      setResetConfirmText('');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to reset data', 'error');
    } finally {
      setResetting(false);
    }
  };

  const handleLoginAs = async (target: AdminUserRecord) => {
    if (!target?.id || target.id === currentUser?.id) return;
    setLoggingInId(target.id);
    try {
      await loginAs(target.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not log in as this user', 'error');
      setLoggingInId(null);
    }
  };

  const handleSave = async () => {
    if (!selectedUserId || !selectedUser || selectedUser.isSuperAdmin || !hasChanges) return;
    setSaving(true);
    try {
      const payload: { role?: string; permissions?: string[]; entityId?: number | null } = {};
      if (roleChanged) payload.role = selectedRole;
      if (permsChanged || roleChanged) payload.permissions = selectedPerms;
      if (entityChanged) payload.entityId = selectedEntityId ? Number(selectedEntityId) : null;

      await adminApi.updateUser(selectedUserId, payload);
      showToast(`Updated settings for ${displayPersonName(selectedUser.name)}`, 'success');
      await load();
      await refreshUser();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save changes', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">User Permissions</h1>
          <p className="text-sm text-gray-500 mt-1">
            Super Admin — sync users from RefexOne, assign roles and navigation menus.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              setResetConfirmText('');
              setShowResetModal(true);
            }}
            disabled={resetting || loading}
            className="px-5 py-2.5 bg-red-600 text-white text-sm font-semibold rounded-lg hover:bg-red-700 disabled:opacity-50 cursor-pointer flex items-center gap-2"
          >
            <i className="ri-delete-bin-2-line"></i>
            Reset Data
          </button>
          <button
            type="button"
            onClick={handleSyncFromRefexOne}
            disabled={syncing || loading}
            className="px-5 py-2.5 bg-indigo-600 text-white text-sm font-semibold rounded-lg hover:bg-indigo-700 disabled:opacity-50 cursor-pointer flex items-center gap-2"
          >
            <i className={syncing ? 'ri-loader-4-line animate-spin' : 'ri-cloud-download-line'}></i>
            {syncing ? 'Syncing...' : 'Sync from RefexOne'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* User list */}
        <div className="lg:col-span-4 bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-gray-100">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-bold text-gray-900">Users</h2>
              <span className="text-xs text-gray-500">{filteredUsers.length} total</span>
            </div>
            <div className="space-y-2">
              <div className="relative">
                <i className="ri-search-line absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm"></i>
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search users..."
                  className="w-full pl-9 pr-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5]/20"
                />
              </div>
              <select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#1E88E5]/20"
              >
                <option value="">All roles</option>
                {roles.map((r) => (
                  <option key={r.role} value={r.role}>
                    {formatRoleDisplayName(r.role)}
                  </option>
                ))}
                <option value="Super Admin">Super Admin</option>
              </select>
            </div>
          </div>
          {loading ? (
            <p className="p-6 text-sm text-gray-500">Loading users...</p>
          ) : (
            <div className="max-h-[520px] overflow-y-auto divide-y divide-gray-100">
              {pagedUsers.map((u) => (
                <div
                  key={u.id}
                  className={`flex items-start gap-2 px-4 py-3 hover:bg-gray-50 transition-colors ${
                    selectedUserId === u.id ? 'bg-[#E3F2FD] border-l-4 border-[#1E88E5]' : ''
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedUserId(u.id)}
                    className="min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <p className="text-sm font-semibold text-gray-900">{displayPersonName(u.name)}</p>
                    <p className="text-xs text-gray-500 mt-0.5 truncate">{u.email}</p>
                    <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                      {getUserDesignation(u) ? (
                        <span className="px-2 py-0.5 rounded text-xs font-medium bg-gray-100 text-gray-600">
                          {getUserDesignation(u)}
                        </span>
                      ) : null}
                      {u.source === 'refexone' && (
                        <span className="px-2 py-0.5 rounded text-xs font-medium bg-indigo-50 text-indigo-600">RefexOne</span>
                      )}
                      {u.entityName ? (
                        <span className="px-2 py-0.5 rounded text-xs font-medium bg-violet-50 text-violet-700">
                          {u.entityCode || u.entityName}
                        </span>
                      ) : null}
                      <span className="text-xs text-[#1E88E5]">{u.permissions.length} menus</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={loggingInId === u.id || u.id === currentUser?.id}
                    onClick={() => void handleLoginAs(u)}
                    className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#0f6b7a] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#0b5361] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
                    title={u.id === currentUser?.id ? 'You are already this user' : `Login as ${displayPersonName(u.name)}`}
                  >
                    <i className={loggingInId === u.id ? 'ri-loader-4-line animate-spin' : 'ri-login-box-line'} />
                    {loggingInId === u.id ? '…' : 'Login'}
                  </button>
                </div>
              ))}
            </div>
          )}
          {!loading && filteredUsers.length > pageSize && (
            <div className="px-5 py-3 border-t border-gray-100 flex items-center justify-between">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="text-xs font-medium text-[#1565C0] disabled:text-gray-300 cursor-pointer"
              >
                Previous
              </button>
              <span className="text-xs text-gray-500">
                Page {page} of {totalPages}
              </span>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="text-xs font-medium text-[#1565C0] disabled:text-gray-300 cursor-pointer"
              >
                Next
              </button>
            </div>
          )}
        </div>

        {/* Permission editor */}
        <div className="lg:col-span-8 bg-white rounded-xl border border-gray-200 shadow-sm">
          {!selectedUser ? (
            <div className="py-20 text-center">
              <i className="ri-user-settings-line text-5xl text-gray-200 mb-4 block"></i>
              <p className="text-gray-500 text-sm">Select a user to manage their role and navigation permissions</p>
            </div>
          ) : selectedUser.isSuperAdmin ? (
            <div className="py-20 text-center px-6">
              <i className="ri-shield-star-line text-5xl text-amber-300 mb-4 block"></i>
              <p className="text-gray-700 font-medium">Super Admin has all navigation access</p>
              <p className="text-sm text-gray-500 mt-1">Role and permissions cannot be modified for Super Admin accounts.</p>
              {selectedUser.id !== currentUser?.id ? (
                <button
                  type="button"
                  disabled={loggingInId === selectedUser.id}
                  onClick={() => void handleLoginAs(selectedUser)}
                  className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#0f6b7a] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#0b5361] disabled:opacity-50 cursor-pointer"
                >
                  <i className={loggingInId === selectedUser.id ? 'ri-loader-4-line animate-spin' : 'ri-login-box-line'} />
                  {loggingInId === selectedUser.id ? 'Logging in…' : 'Login as this user'}
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <div className="px-6 py-5 border-b border-gray-100">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0">
                    <h2 className="text-base font-bold text-gray-900">{displayPersonName(selectedUser.name)}</h2>
                    <p className="text-xs text-gray-500 mt-0.5">{selectedUser.email}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={loggingInId === selectedUser.id || selectedUser.id === currentUser?.id}
                      onClick={() => void handleLoginAs(selectedUser)}
                      className="px-5 py-2.5 bg-[#0f6b7a] text-white text-sm font-semibold rounded-lg hover:bg-[#0b5361] disabled:opacity-50 cursor-pointer flex items-center gap-2"
                    >
                      <i className={loggingInId === selectedUser.id ? 'ri-loader-4-line animate-spin' : 'ri-login-box-line'}></i>
                      {loggingInId === selectedUser.id ? 'Logging in…' : 'Login as this user'}
                    </button>
                    <button
                      type="button"
                      onClick={handleSave}
                      disabled={saving || !hasChanges}
                      className="px-5 py-2.5 bg-[#1E88E5] text-white text-sm font-semibold rounded-lg hover:bg-[#1565C0] disabled:opacity-50 cursor-pointer flex items-center gap-2"
                    >
                      <i className="ri-save-line"></i>
                      {saving ? 'Saving...' : 'Save Changes'}
                    </button>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap items-end gap-4">
                  <div className="min-w-[220px]">
                    <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">
                      User Role
                    </label>
                    <select
                      value={selectedRole}
                      onChange={(e) => {
                        const nextRole = e.target.value;
                        setSelectedRole(nextRole);
                        const roleEntry = roles.find((r) => r.role === nextRole);
                        if (roleEntry) {
                          setSelectedPerms([...roleEntry.defaultPermissions]);
                          showToast(`Menus updated for role: ${nextRole}`, 'success');
                        }
                      }}
                      className="w-full px-3 py-2.5 border border-gray-200 rounded-lg text-sm font-medium text-gray-900 focus:outline-none focus:ring-2 focus:ring-[#1E88E5]/20"
                    >
                      {roles.map((r) => (
                        <option key={r.role} value={r.role}>
                          {formatRoleDisplayName(r.role)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-[220px]">
                    <label className="block text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5">
                      Dashboard Entity
                    </label>
                    <select
                      value={selectedEntityId}
                      onChange={(e) =>
                        setSelectedEntityId(e.target.value ? Number(e.target.value) : '')
                      }
                      className="w-full px-3 py-2.5 border border-gray-200 rounded-lg text-sm font-medium text-gray-900 focus:outline-none focus:ring-2 focus:ring-[#1E88E5]/20"
                    >
                      <option value="">All entities (no filter)</option>
                      {entityOptions.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.name} {e.code ? `(${e.code})` : ''}
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-gray-500 mt-1">
                      For L1/L2: enable <strong>Dashboard</strong> under CFO menus, then pick entity — Financial
                      Insights shows only that entity (default selected). My Tasks are not filtered.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={applyRoleDefaults}
                    className="px-4 py-2.5 border border-[#90CAF9] text-[#1565C0] text-sm font-medium rounded-lg hover:bg-[#E3F2FD] cursor-pointer flex items-center gap-2"
                  >
                    <i className="ri-refresh-line"></i>
                    Apply role default menus
                  </button>
                  {roleChanged && (
                    <p className="text-xs text-amber-600 flex items-center gap-1">
                      <i className="ri-information-line"></i>
                      Role changed — default menus applied. Click Save Changes.
                    </p>
                  )}
                </div>
              </div>

              <div className="p-6 max-h-[520px] overflow-y-auto space-y-6">
                {selectedRole === 'CFO' ? (
                  <p className="text-xs text-violet-700 bg-violet-50 border border-violet-100 rounded-lg px-3 py-2">
                    CFO users only see the menus below.
                  </p>
                ) : selectedRole === 'HOD Approver' || selectedRole === 'PR Manager' ? (
                  <p className="text-xs text-sky-800 bg-sky-50 border border-sky-100 rounded-lg px-3 py-2">
                    Select any menus below for this {selectedRole === 'PR Manager' ? 'L2 Manager' : 'L1 Manager'}.
                    Only checked menus appear in their sidebar after Save. For Financial Insights, check{' '}
                    <strong>Dashboard</strong> under CFO and assign a Dashboard Entity above.
                  </p>
                ) : null}
                {Object.entries(visibleGroupedCatalog).map(([group, items]) => (
                  <div key={group}>
                    <h3 className="text-xs font-bold text-gray-500 uppercase tracking-wide mb-3">{group}</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {items.map((item) => {
                        const checked = selectedPerms.includes(item.code);
                        return (
                          <label
                            key={item.code}
                            className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors ${
                              checked ? 'border-[#64B5F6] bg-[#E3F2FD]/60' : 'border-gray-200 hover:bg-gray-50'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => togglePerm(item.code)}
                              className="mt-0.5 text-[#1E88E5] rounded"
                            />
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-gray-900 flex items-center gap-1.5">
                                <i className={`${item.icon} text-[#1E88E5]`}></i>
                                {item.label}
                              </p>
                              <p className="text-xs text-gray-400 truncate">{item.path}</p>
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {showResetModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl w-full max-w-md shadow-xl">
            <div className="px-6 py-4 border-b flex items-center justify-between">
              <h2 className="text-lg font-bold text-red-700 flex items-center gap-2">
                <i className="ri-error-warning-line"></i>
                Reset All Data
              </h2>
              <button
                type="button"
                onClick={() => !resetting && setShowResetModal(false)}
                className="text-gray-400 hover:text-gray-600 cursor-pointer"
              >
                <i className="ri-close-line text-xl"></i>
              </button>
            </div>
            <div className="p-6 space-y-4">
              <p className="text-sm text-gray-700">
                This permanently deletes <strong>PRs, POs, and RFQs</strong> only (including related
                approvals, tasks, line items, and document number sequences).
              </p>
              <p className="text-sm text-gray-600">
                Kept: <strong>users</strong>, <strong>permissions</strong>, <strong>departments</strong>,
                and all <strong>master data</strong> (vendors, items, entities, letterheads, categories).
              </p>
              <div>
                <label className="block text-xs font-semibold text-gray-600 mb-1.5">
                  Type <span className="font-mono text-red-600">RESET</span> to confirm
                </label>
                <input
                  value={resetConfirmText}
                  onChange={(e) => setResetConfirmText(e.target.value)}
                  placeholder="RESET"
                  disabled={resetting}
                  className="w-full px-3 py-2.5 border border-red-200 rounded-lg text-sm font-mono focus:outline-none focus:ring-2 focus:ring-red-500"
                />
              </div>
            </div>
            <div className="px-6 py-4 border-t flex gap-3 justify-end">
              <button
                type="button"
                onClick={() => setShowResetModal(false)}
                disabled={resetting}
                className="px-4 py-2 border border-gray-200 rounded-lg text-sm cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleResetData}
                disabled={resetting || resetConfirmText.trim().toUpperCase() !== 'RESET'}
                className="px-4 py-2 bg-red-600 text-white rounded-lg text-sm font-semibold hover:bg-red-700 disabled:opacity-50 cursor-pointer inline-flex items-center gap-2"
              >
                <i className={resetting ? 'ri-loader-4-line animate-spin' : 'ri-delete-bin-2-line'}></i>
                {resetting ? 'Resetting…' : 'Reset All Data'}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-6 right-6 z-50">
          <div className={`px-5 py-3 rounded-xl shadow-lg flex items-center gap-2 text-sm font-semibold ${
            toast.type === 'success' ? 'bg-emerald-700 text-white' : 'bg-red-700 text-white'
          }`}>
            <i className={toast.type === 'success' ? 'ri-check-double-line' : 'ri-close-circle-line'}></i>
            {toast.text}
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}
