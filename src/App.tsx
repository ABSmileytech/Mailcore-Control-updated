import { useEffect, useState } from 'react';
import {
  Activity,
  Building2,
  ClipboardList,
  KeyRound,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Settings,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { apiRequest, setOnUnauthorized, setSessionToken } from './lib/api.ts';
import type { AdminUser, NavSection } from './types/admin.ts';
import { AuthGate } from './components/AuthGate.tsx';
import { OverviewPage } from './components/OverviewPage.tsx';
import { TenantsPage } from './components/TenantsPage.tsx';
import { PlansPage } from './components/PlansPage.tsx';
import { LicencesPage } from './components/LicencesPage.tsx';
import { AdministratorsPage } from './components/AdministratorsPage.tsx';
import { IntegrationsPage } from './components/IntegrationsPage.tsx';
import { AuditLogsPage } from './components/AuditLogsPage.tsx';
import { SettingsPage } from './components/SettingsPage.tsx';

const NAV_ITEMS: Array<{ id: NavSection; label: string; permission: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Overview', permission: 'dashboard.read', icon: LayoutDashboard },
  { id: 'tenants', label: 'Tenants', permission: 'tenants.read', icon: Building2 },
  { id: 'plans', label: 'Plans & Billing', permission: 'plans.read', icon: Layers },
  { id: 'licences', label: 'Licences', permission: 'licences.read', icon: KeyRound },
  { id: 'administrators', label: 'Administrators', permission: 'admins.read', icon: Users },
  { id: 'integrations', label: 'API & Monitoring', permission: 'integrations.read', icon: Activity },
  { id: 'audit', label: 'Audit Logs', permission: 'audit.read', icon: ClipboardList },
  { id: 'settings', label: 'Settings', permission: 'settings.read', icon: Settings },
];

export default function App() {
  const [admin, setAdmin] = useState<AdminUser | null>(null);
  const [section, setSection] = useState<NavSection>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    setOnUnauthorized(() => {
      setAdmin(null);
    });
    return () => setOnUnauthorized(null);
  }, []);

  async function handleSignOut() {
    try {
      await apiRequest('/api/admin/auth/logout', { method: 'POST' });
    } catch {
      // ignore logout network errors
    }
    setSessionToken(null);
    setAdmin(null);
    setSection('overview');
  }

  if (!admin) {
    return <AuthGate onAuthenticated={setAdmin} />;
  }

  const visibleNav = NAV_ITEMS.filter(
    (item) =>
      admin.roleCode === 'super_admin' ||
      item.id === 'settings' ||
      admin.permissions.includes(item.permission),
  );

  const activeNav = visibleNav.find((n) => n.id === section) || visibleNav[0];

  return (
    <div className="min-h-screen bg-slate-50 flex">
      {/* Desktop Dark Slate Sidebar */}
      <aside className="hidden lg:flex lg:w-[248px] shrink-0 flex-col bg-slate-900 text-slate-200 border-r border-slate-800 sticky top-0 h-screen">
        <div className="h-15 flex items-center gap-2.5 px-5 border-b border-slate-800">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-600 shrink-0">
            <ShieldCheck className="h-4 w-4 text-white" aria-hidden="true" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
            Mailcore Control
          </span>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-100'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-slate-800 p-4">
          <div className="truncate text-xs font-medium text-white">{admin.fullName}</div>
          <div className="truncate text-[11px] text-slate-400 mt-0.5">{admin.roleName}</div>
          <button
            type="button"
            onClick={handleSignOut}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Sign out</span>
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden bg-slate-900/50 backdrop-blur-[1px]">
          <aside className="w-64 bg-slate-900 text-slate-200 flex flex-col h-full">
            <div className="h-14 flex items-center justify-between px-4 border-b border-slate-800">
              <span className="text-sm font-semibold text-white">Mailcore Control</span>
              <button type="button" onClick={() => setMobileMenuOpen(false)} className="text-slate-400 hover:text-white">
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
              {visibleNav.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSection(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm font-medium ${
                      active ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="border-t border-slate-800 p-4">
              <button
                type="button"
                onClick={handleSignOut}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs font-medium text-slate-300"
              >
                <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Sign out</span>
              </button>
            </div>
          </aside>
          <div className="flex-1" onClick={() => setMobileMenuOpen(false)} />
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-15 bg-white border-b border-slate-200 flex items-center justify-between gap-4 px-4 sm:px-6 lg:px-8 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden rounded-lg p-1.5 text-slate-600 hover:bg-slate-100"
            >
              <Menu className="w-5 h-5" aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2 text-sm truncate">
              <span className="text-slate-500 hidden sm:inline">Super Admin</span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <span className="font-semibold text-slate-900 truncate">{activeNav?.label}</span>
            </div>
          </div>

          <div className="flex items-center gap-4 text-xs text-slate-600 shrink-0">
            <span className="hidden md:inline font-mono text-slate-500 whitespace-nowrap">{admin.email}</span>
            <button
              type="button"
              onClick={handleSignOut}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
            >
              Sign out
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1440px] w-full mx-auto">
          {section === 'overview' && <OverviewPage onNavigate={setSection} />}
          {section === 'tenants' && <TenantsPage currentAdmin={admin} />}
          {section === 'plans' && <PlansPage currentAdmin={admin} />}
          {section === 'licences' && <LicencesPage currentAdmin={admin} />}
          {section === 'administrators' && <AdministratorsPage currentAdmin={admin} />}
          {section === 'integrations' && <IntegrationsPage currentAdmin={admin} />}
          {section === 'audit' && <AuditLogsPage />}
          {section === 'settings' && <SettingsPage currentAdmin={admin} onAdminUpdated={setAdmin} />}
        </main>
      </div>
    </div>
  );
}
