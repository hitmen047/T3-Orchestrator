import { LoaderCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden className={cn('size-4 animate-spin text-muted-foreground', className)} />;
}

// Avoid painting a moving gradient while a large sheet slides into view.
export function Skeleton({ className, variant = 'shimmer' }: { className?: string; variant?: 'shimmer' | 'static' }) {
  return (
    <div
      className={cn(
        'rounded-md',
        variant === 'static'
          ? 'bg-muted'
          : 'animate-shimmer bg-[linear-gradient(90deg,var(--muted)_25%,var(--accent)_50%,var(--muted)_75%)] bg-[length:200%_100%]',
        className,
      )}
    />
  );
}
