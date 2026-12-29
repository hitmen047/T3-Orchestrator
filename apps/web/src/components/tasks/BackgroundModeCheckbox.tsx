import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const hint = 'Ask agents to work without taking focus or control of the host, including during tests and reviews. This prompt cannot guarantee desktop isolation.';

export function BackgroundModeCheckbox({ checked, disabled, onChange, compact = false }: {
  checked?: boolean | null;
  disabled?: boolean;
  onChange: (enabled: true | null) => void;
  compact?: boolean;
}) {
  const id = useId();
  const description = compact ? 'Saves immediately for future turns. ' + hint : hint;
  return (
    <Tip disabled={!compact} content={description}>
      <label className={cn(
        'flex min-w-0 gap-2 text-xs',
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
        compact ? 'items-center gap-1.5 py-1 text-[11px] text-muted-foreground hover:text-foreground' : 'items-start',
      )}>
        <Checkbox
          checked={checked === true}
          disabled={disabled}
          aria-labelledby={id}
          aria-describedby={id + '-hint'}
          onCheckedChange={(value) => onChange(value === true ? true : null)}
          className={compact ? 'size-3.5' : 'mt-0.5'}
        />
        <span>
          <span id={id} className="font-medium">{compact ? 'Background' : 'Run in the background'}</span>
          <span id={id + '-hint'} className={compact ? 'sr-only' : 'mt-0.5 block text-muted-foreground'}>
            {description}
          </span>
        </span>
      </label>
    </Tip>
  );
}
