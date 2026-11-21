import { RefreshCw, Wallet } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SidebarTrigger } from '@/components/ui/sidebar';
import type { Page } from './app-sidebar.js';

export function SiteHeader({
  page,
  environment,
  simulation,
  wallet,
  onConnect,
  onRefresh,
  tools,
}: {
  page: Page;
  environment: string;
  simulation: boolean;
  wallet: string;
  onConnect: () => void;
  onRefresh: () => void;
  tools?: ReactNode;
}) {
  return (
    <header className="topbar">
      <div className="topbar-row">
        <div className="breadcrumb">
          <SidebarTrigger aria-label="Toggle sidebar" className="size-9" />
          <span className="hidden sm:inline">Workspace</span>
          <span className="hidden sm:inline" aria-hidden="true">
            /
          </span>
          <strong>{page}</strong>
        </div>
        <Badge
          variant="outline"
          className={
            simulation
              ? 'topbar-environment text-[color:var(--warning)]'
              : 'topbar-environment'
          }
        >
          {environment}
        </Badge>
        <div className="topbar-actions">
          <Button
            variant="outline"
            size="icon"
            onClick={onRefresh}
            aria-label="Refresh state"
            title="Refresh state"
          >
            <RefreshCw aria-hidden="true" />
          </Button>
          <Button onClick={onConnect}>
            <Wallet aria-hidden="true" />
            {wallet}
          </Button>
        </div>
      </div>
      {tools && <div className="preview">{tools}</div>}
    </header>
  );
}
