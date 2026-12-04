import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  Ref,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
} from 'react';

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

type ButtonVariant = 'primary' | 'secondary' | 'link' | 'danger';

const BUTTON_BASE =
  'inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl px-4 py-2 text-[0.95rem] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60';

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-accent-ink hover:brightness-110',
  secondary: 'border border-line-strong bg-transparent font-medium text-ink hover:bg-panel-soft',
  danger: 'bg-danger text-danger-ink hover:brightness-110',
  link: 'min-h-0 px-0.5 py-0.5 text-accent underline underline-offset-2 hover:no-underline',
};

export function Button({
  variant = 'primary',
  className,
  type = 'button',
  ref,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; ref?: Ref<HTMLButtonElement> }) {
  return <button ref={ref} type={type} className={cx(BUTTON_BASE, BUTTON_VARIANTS[variant], className)} {...rest} />;
}

export function Card({
  className,
  children,
  labelledBy,
}: {
  className?: string;
  children: ReactNode;
  labelledBy?: string;
}) {
  return (
    <section
      aria-labelledby={labelledBy}
      className={cx('rounded-2xl border border-line bg-panel p-5 shadow-card', className)}
    >
      {children}
    </section>
  );
}

/** Small uppercase heading inside a card (the look the page has always had). */
export function CardTitle({ children, className, id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <h2 id={id} className={cx('text-sm font-semibold tracking-wider text-muted uppercase', className)}>
      {children}
    </h2>
  );
}

export function Hint({ children, className, id }: { children: ReactNode; className?: string; id?: string }) {
  return (
    <p id={id} className={cx('text-sm leading-relaxed text-muted', className)}>
      {children}
    </p>
  );
}

export type Tone = 'ok' | 'warn' | 'error' | 'neutral';

const ALERT_TONES: Record<Tone, string> = {
  ok: 'border-ok bg-ok-soft text-ok',
  warn: 'border-warn bg-warn-soft text-warn',
  error: 'border-danger bg-danger-soft text-danger',
  neutral: 'border-line bg-panel-soft text-ink',
};

export function Alert({
  tone = 'neutral',
  children,
  role = 'status',
  className,
}: {
  tone?: Tone;
  children: ReactNode;
  role?: 'status' | 'alert';
  className?: string;
}) {
  return (
    <div role={role} className={cx('rounded-xl border px-3.5 py-2.5 text-sm', ALERT_TONES[tone], className)}>
      {children}
    </div>
  );
}

const FIELD =
  'w-full rounded-[10px] border border-line-strong bg-panel-soft px-3.5 py-2.5 text-base text-ink placeholder:text-muted/75 focus-visible:outline-2 focus-visible:outline-offset-1';

export function TextInput({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input type="text" className={cx(FIELD, className)} {...rest} />;
}

export function TextArea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cx(FIELD, 'min-h-28 resize-y font-mono text-[0.86rem] leading-snug', className)}
      {...rest}
    />
  );
}

export function SelectInput({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cx(FIELD, 'min-h-11', className)} {...rest}>
      {children}
    </select>
  );
}

export function Label({ htmlFor, children, className }: { htmlFor: string; children: ReactNode; className?: string }) {
  return (
    <label htmlFor={htmlFor} className={cx('text-[0.98rem] font-semibold', className)}>
      {children}
    </label>
  );
}

/** An on/off setting. Real role="switch" button, labelled by `labelledBy`. */
export function Switch({
  checked,
  onChange,
  labelledBy,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  labelledBy: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-7 w-[3.2rem] shrink-0 cursor-pointer items-center rounded-full p-[0.15rem] transition-colors disabled:cursor-not-allowed disabled:opacity-60',
        checked ? 'bg-accent' : 'bg-line-strong'
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'block size-[1.35rem] rounded-full bg-panel shadow transition-transform',
          checked && 'translate-x-[1.4rem]'
        )}
      />
    </button>
  );
}

export function ProgressBar({
  value,
  label,
  valueText,
  over = false,
  className,
}: {
  /** 0–100. */
  value: number;
  label: string;
  valueText: string;
  over?: boolean;
  className?: string;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-valuetext={valueText}
      className={cx('h-2.5 overflow-hidden rounded-full border border-line bg-bg-soft', className)}
    >
      <div
        className={cx('h-full rounded-full transition-[width] duration-300', over ? 'bg-danger' : 'bg-accent')}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className="rounded-full border border-line-strong px-2 py-0.5 text-xs text-muted">{children}</span>;
}
