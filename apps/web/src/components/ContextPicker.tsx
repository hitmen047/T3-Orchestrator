import type { ContextLink, TaskDepView } from '@t3-orchestra/shared';
import { DepsPicker } from './DepsPicker';
import { Field } from './fields';
import { Input } from './ui/input';
import { stageLabel } from '@/lib/stage';

export const taskOptions = (tasks: TaskDepView[]) => tasks.slice().sort((a, b) => b.number - a.number)
  .map((t) => ({ value: t.id, label: '#' + t.number, title: t.title, meta: stageLabel(t.stage) }));

interface Props {
  tasks: TaskDepView[];
  value: ContextLink[];
  onChange: (links: ContextLink[]) => void;
  disabled?: boolean;
}

export function ContextPicker({ tasks, value, onChange, disabled }: Props) {
  const ids = value.map((l) => l.taskId);
  const options = taskOptions(tasks.filter((t) => t.stage !== 'discarded' || ids.includes(t.id)));
  return (
    <Field label="Context tasks (optional)" hint="Shared with the executor and reviewer. These links do not delay auto-run.">
      <DepsPicker
        options={options.map((o) => ({ ...o, disabled: ids.length >= 20, disabledReason: '20 task limit' }))}
        placeholder="Add context task"
        value={ids}
        disabled={disabled}
        onChange={(next) => onChange(next.map((taskId) => value.find((l) => l.taskId === taskId) ?? { taskId, note: '' }))}
      />
      {value.map((l) => {
        const t = tasks.find((t) => t.id === l.taskId);
        return (
          <label className="mt-1 grid gap-1 text-xs text-muted-foreground" key={l.taskId}>
            <span className="truncate">#{t?.number} · {t?.title}</span>
            <Input value={l.note} maxLength={1000} disabled={disabled} placeholder="What should the agents check? (optional)"
              onChange={(e) => onChange(value.map((other) => other === l ? { ...l, note: e.target.value } : other))} />
          </label>
        );
      })}
    </Field>
  );
}
