import { cn } from 'cn';
import { ChevronDown } from 'lucide-react';
import type { ComponentProps } from 'react';

export function NativeSelect({
  className,
  ...props
}: ComponentProps<'select'>) {
  return (
    <span className="relative inline-flex min-w-0 max-w-full">
      <select
        className={cn(
          'h-9 w-full min-w-0 appearance-none rounded-md border border-input bg-background ps-2.5 pe-9 text-sm disabled:opacity-50 forced-colors:appearance-auto forced-colors:pe-2.5',
          className,
        )}
        {...props}
      />
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute end-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground forced-colors:hidden"
      />
    </span>
  );
}
