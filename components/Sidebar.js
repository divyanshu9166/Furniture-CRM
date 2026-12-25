'use client';

import Link from 'next/link';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import {
  LayoutDashboard,
  Users,
  Calendar,
  CalendarClock,
  Package,
  ShoppingCart,
  Megaphone,
  MessageSquare,
  Settings,
  ChevronLeft,
  ChevronRight,
  Headphones,
  UserPlus,
  UsersRound,
  Receipt,
  Ruler,
  KeyRound,
  X,
  Trash2,
  MailPlus,
  Truck,
  Warehouse,
  FileSpreadsheet,
  FileText,
  Factory,
  Wallet,
  BarChart3,
  Calculator,
  Building2,
  Banknote,
  Facebook,
  Instagram,
  Star,
  Radar,
  Gavel,
} from 'lucide-react';
import { useState, useEffect } from 'react';
import { useSession } from '@/components/AuthProvider';
import { useSidebarContext } from './SidebarContext';
import { getStoreSettings } from '@/app/actions/settings';
import { getIndiaMartConfig } from '@/app/actions/indiamart';
import { sectionForPath } from "@/lib/section-catalog";

// role: which roles can see this item. undefined = all authenticated users
const navItems = [
  { href: '/staff-portal', label: 'Staff Portal', icon: KeyRound, roles: ['STAFF'] },
  { href: '/', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/walkins', label: 'Walk-ins', icon: UserPlus },
  { href: '/leads', label: 'Leads', icon: Users },
  { href: '/follow-ups', label: 'Follow-ups', icon: CalendarClock },
  { href: '/indiamart-leads', label: 'IndiaMART Leads', icon: Building2, roles: ['ADMIN', 'MANAGER'] },
  { href: '/prospects', label: 'Prospects', icon: Radar, roles: ['ADMIN', 'MANAGER'] },
  { href: '/tenders', label: 'Tender Radar', icon: Gavel, roles: ['ADMIN', 'MANAGER'] },
  { href: '/staff', label: 'Staff', icon: UsersRound, roles: ['ADMIN', 'MANAGER'] },
  { href: '/appointments', label: 'Appointments', icon: Calendar },
  { href: '/inventory', label: 'Inventory', icon: Package },
  { href: '/orders', label: 'Orders', icon: ShoppingCart },
  { href: '/quotations', label: 'Quotations', icon: FileText },
  { href: '/billing', label: 'Billing & POS', icon: Receipt, roles: ['ADMIN', 'MANAGER'] },
  { href: '/purchases', label: 'Purchases', icon: Truck, roles: ['ADMIN', 'MANAGER'] },
  { href: '/godowns', label: 'Godowns', icon: Warehouse, roles: ['ADMIN', 'MANAGER', 'STAFF'] },
  { href: '/custom-orders', label: 'Custom Orders', icon: Ruler },
  { href: '/manufacturing', label: 'Manufacturing', icon: Factory, roles: ['ADMIN', 'MANAGER', 'STAFF'] },
  { href: '/drafts', label: 'Drafts', icon: Trash2, roles: ['ADMIN', 'MANAGER'] },
  { href: '/marketing', label: 'Marketing Hub', icon: Megaphone, roles: ['ADMIN', 'MANAGER'] },
  { href: '/email-marketing', label: 'Email Marketing', icon: MailPlus, roles: ['ADMIN', 'MANAGER'] },
  { href: '/whatsapp-marketing', label: 'WhatsApp Marketing', icon: Megaphone, roles: ['ADMIN', 'MANAGER'] },
  { href: '/social-inbox', label: 'Instagram & FB Inbox', icon: MessageSquare, roles: ['ADMIN', 'MANAGER'] },
  { href: '/calls', label: 'Call Center', icon: Headphones },
  { href: '/reviews', label: 'Google Reviews', icon: Star },
  { href: '/gst', label: 'GST Compliance', icon: FileSpreadsheet, roles: ['ADMIN', 'MANAGER'] },
  { href: '/expenses', label: 'Expenses', icon: Calculator, roles: ['ADMIN', 'MANAGER', 'STAFF'] },
  { href: '/payments', label: 'Daily Payments', icon: Banknote, roles: ['ADMIN', 'MANAGER', 'STAFF'] },
  { href: '/payroll', label: 'Payroll', icon: Wallet, roles: ['ADMIN'] },
  { href: '/financials', label: 'Financials', icon: BarChart3, roles: ['ADMIN'] },
  { href: '/settings', label: 'Settings', icon: Settings, roles: ['ADMIN'] },
];

export default function Sidebar() {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const { sidebarOpen, setSidebarOpen } = useSidebarContext();
  const { data: session } = useSession();

  const [logoUrl, setLogoUrl] = useState('/logo.png');
  const [indiaMartEnabled, setIndiaMartEnabled] = useState(false);

  useEffect(() => {
    if (!sidebarOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = event => { if (event.key === 'Escape') setSidebarOpen(false); };
    const desktop = window.matchMedia('(min-width: 768px)');
    const onResize = () => { if (desktop.matches) setSidebarOpen(false); };
    window.addEventListener('keydown', onKeyDown);
    desktop.addEventListener('change', onResize);
    onResize();
    return () => { document.body.style.overflow = previousOverflow; window.removeEventListener('keydown', onKeyDown); desktop.removeEventListener('change', onResize); };
  }, [sidebarOpen, setSidebarOpen]);

  useEffect(() => {
    getStoreSettings().then(res => {
      if (res.success && res.data.logo) setLogoUrl(res.data.logo);
    });
    getIndiaMartConfig().then(res => {
      if (res.success) setIndiaMartEnabled(!!res.data.enabled);
    });
    const handleLogoUpdate = (e) => setLogoUrl(e.detail);
    window.addEventListener('logo-updated', handleLogoUpdate);
    return () => window.removeEventListener('logo-updated', handleLogoUpdate);
  }, []);

  const userRole = session?.user?.role || 'STAFF';
  const userName = session?.user?.name || 'User';
  const userInitials = userName.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();

  const roleLabel = userRole === 'ADMIN' ? 'Administrator' : userRole === 'MANAGER' ? 'Manager' : 'Staff';

  // Use the same section policy as the server. Wait for it before showing links.
  const visibleNav = navItems.filter(item => {
    if (!session?.user) return false;
    if (item.href === "/settings") return userRole === "ADMIN";
    if (item.href === "/staff-portal" && userRole === "ADMIN") return false;
    if (item.href === '/indiamart-leads' && !indiaMartEnabled) return false;
    return session.sections?.includes(sectionForPath(item.href));
  });

  return (
    <>
      {/* Mobile overlay backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-[55] md:hidden animate-[fade-in_0.2s_ease]"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`
          fixed top-0 left-0 h-dvh bg-sidebar flex flex-col z-[60] transition-all duration-300
          ${/* Top safe-area clearance so the header clears the mobile status bar/notch */ ''}
          max-md:pt-[max(env(safe-area-inset-top),12px)]
          ${/* Desktop */ ''}
          max-md:w-[min(280px,calc(100vw-32px))]
          ${sidebarOpen ? 'max-md:translate-x-0' : 'max-md:translate-x-[-100%]'}
          ${collapsed ? 'md:w-[68px]' : 'md:w-[260px]'}
        `}
      >
        {/* Logo */}
        <div className="flex items-center justify-between px-5 h-[64px] border-b border-white/10 flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 overflow-hidden">
              <Image src={logoUrl} alt="Furniture CRM Logo" width={32} height={32} className="object-contain" priority />
            </div>
            {(!collapsed || sidebarOpen) && (
              <div>
                <h1 className="text-sm font-semibold text-white tracking-wide">Furzentic</h1>
                <p className="text-[10px] text-white/40 tracking-widest uppercase">{roleLabel}</p>
              </div>
            )}
          </div>
          {/* Mobile close button */}
          <button
            onClick={() => setSidebarOpen(false)}
            className="md:hidden touch-target p-1.5 rounded-lg text-white/40 hover:text-white/70 hover:bg-white/5 transition-colors"
            aria-label="Close sidebar menu"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 min-h-0 py-3 px-2.5 space-y-0.5 overflow-y-auto overscroll-contain">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const isActive = pathname === item.href;

            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setSidebarOpen(false)}
                className={`flex items-center gap-3 px-3 py-2 max-md:min-h-11 rounded-lg text-[13px] font-medium transition-all duration-150 ${isActive
                  ? 'bg-white/15 text-white'
                  : 'text-white/50 hover:text-white/80 hover:bg-white/5'
                  }`}
                title={collapsed && !sidebarOpen ? item.label : undefined}
              >
                <Icon className={`w-[17px] h-[17px] flex-shrink-0 ${isActive ? 'text-white' : ''}`} />
                {(!collapsed || sidebarOpen) && <span>{item.label}</span>}
              </Link>
            );
          })}
        </nav>

        {/* User section (mobile only) */}
        <div className="md:hidden shrink-0 px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))] border-t border-white/10">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-full bg-stone-700 flex items-center justify-center text-white text-xs font-semibold">
              {userInitials}
            </div>
            <div>
              <p className="text-sm font-medium text-white">{userName}</p>
              <p className="text-[10px] text-white/40">{roleLabel}</p>
            </div>
          </div>
        </div>

        {/* Collapse toggle (desktop only) */}
        <button
          onClick={() => setCollapsed(!collapsed)}
          className="hidden md:flex mx-2.5 mb-3 p-2 rounded-lg border border-white/10 text-white/40 hover:text-white/70 hover:bg-white/5 transition-all duration-150 items-center justify-center"
        >
          {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
        </button>
      </aside>
    </>
  );
}

export function useSidebarWidth() {
  return 260;
}
