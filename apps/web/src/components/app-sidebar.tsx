import {
  ArrowDownUp,
  ArrowUpRight,
  LayoutDashboard,
  LifeBuoy,
  Settings2,
  Wallet,
} from 'lucide-react';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar';

const navigation = [
  { title: 'Overview', icon: LayoutDashboard },
  { title: 'Settlement', icon: ArrowDownUp },
  { title: 'Configuration', icon: Settings2 },
  { title: 'Recovery', icon: LifeBuoy },
  { title: 'Export & history', icon: ArrowUpRight },
] as const;

export type Page = (typeof navigation)[number]['title'];

export function AppSidebar({
  page,
  onNavigate,
  activeSettlement,
}: {
  page: Page;
  onNavigate: (page: Page) => void;
  activeSettlement: boolean;
}) {
  const { setOpenMobile } = useSidebar();
  return (
    <Sidebar variant="inset" collapsible="icon">
      <SidebarHeader className="px-2 pt-4 pb-5">
        <a
          className="brand"
          aria-label="Reactive402, skip to content"
          href="#main"
        >
          <span className="brand-mark">
            <Wallet aria-hidden="true" />
          </span>
          <span className="group-data-[collapsible=icon]:hidden">
            <strong>
              reactive<span className="positive">402</span>
            </strong>
            <small>Merchant treasury</small>
          </span>
        </a>
      </SidebarHeader>
      <SidebarContent className="px-2">
        <nav aria-label="Treasury navigation">
          <SidebarMenu>
            {navigation.map(({ title, icon: Icon }) => (
              <SidebarMenuItem key={title}>
                <SidebarMenuButton
                  className="nav-item"
                  isActive={page === title}
                  aria-current={page === title ? 'page' : undefined}
                  aria-label={title}
                  tooltip={title}
                  onClick={() => {
                    onNavigate(title);
                    setOpenMobile(false);
                  }}
                >
                  <Icon aria-hidden="true" />
                  <span>{title}</span>
                  {title === 'Settlement' && activeSettlement && (
                    <span className="nav-dot" aria-hidden="true" />
                  )}
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </nav>
      </SidebarContent>
      <SidebarFooter className="group-data-[collapsible=icon]:hidden">
        <div className="sidebar-bottom">
          <strong>
            <span className="status-dot" />
            Reactive Omni
          </strong>
          <small>Coordinated on Lasna · Sweep only</small>
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
