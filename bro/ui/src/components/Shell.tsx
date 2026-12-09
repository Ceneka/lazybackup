import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { SECTIONS, type SectionId } from '../sections';
import { SectionGlyph } from './Icons';
import { cx } from './primitives';

/**
 * The paired layout, one DOM tree for both widths.
 *
 * - Narrow (<768 px): stacked. Banner and status header, then the section tab
 *   bar, then the section.
 * - Wide (≥768 px): a left column with the brand and a vertical section list;
 *   the header and the section sit in the right column.
 */
export function Shell({
  header,
  tabs,
  children,
}: {
  /** Update banner and status header. */
  header: ReactNode;
  tabs: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-y-4 px-4 pt-5 pb-14 md:grid-cols-[13.5rem_minmax(0,1fr)] md:gap-x-7 md:px-8 md:pt-8">
      <div className="min-w-0 md:col-start-2 md:row-start-1">{header}</div>
      <nav aria-label="LazyBro sections" className="md:sticky md:top-8 md:col-start-1 md:row-span-2 md:row-start-1 md:self-start">
        <p className="mb-5 hidden text-lg font-semibold tracking-tight md:block">LazyBro</p>
        {tabs}
      </nav>
      <main className="@container min-w-0 md:col-start-2 md:row-start-2">{children}</main>
    </div>
  );
}

export function SectionTabs({ active, onSelect }: { active: SectionId; onSelect: (id: SectionId) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const focused = refs.current.findIndex((node) => node === document.activeElement);
    const index = focused >= 0 ? focused : SECTIONS.findIndex((s) => s.id === active);
    const last = SECTIONS.length - 1;
    let next: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = index >= last ? 0 : index + 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = index <= 0 ? last : index - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = last;
    if (next === null) return;
    event.preventDefault();
    onSelect(SECTIONS[next].id);
    refs.current[next]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label="Sections"
      aria-orientation="horizontal"
      onKeyDown={onKeyDown}
      className="flex gap-1 rounded-2xl border border-line bg-panel p-1 md:flex-col md:border-0 md:bg-transparent md:p-0"
    >
      {SECTIONS.map((section, index) => {
        const selected = section.id === active;
        return (
          <button
            key={section.id}
            ref={(node) => {
              refs.current[index] = node;
            }}
            type="button"
            role="tab"
            id={`tab-${section.id}`}
            aria-controls={`panel-${section.id}`}
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(section.id)}
            className={cx(
              'flex min-h-11 min-w-0 flex-1 cursor-pointer items-center justify-center gap-2.5 rounded-xl px-1.5 py-2 text-sm font-semibold whitespace-nowrap transition-colors md:flex-none md:justify-start md:px-3.5 md:text-[0.95rem]',
              selected ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-panel-soft hover:text-ink'
            )}
          >
            <SectionGlyph icon={section.icon} className="hidden md:block" />
            {section.label}
          </button>
        );
      })}
    </div>
  );
}

/** One section's panel. Only the active section is mounted. */
export function SectionPanel({ id, children }: { id: SectionId; children: ReactNode }) {
  return (
    <div role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} className="grid gap-4 @3xl:gap-5">
      {children}
    </div>
  );
}

/** Narrow screens show the brand above the header; wide screens show it in the sidebar. */
export function CompactBrand() {
  return <p className="mb-1 text-sm font-semibold tracking-wide text-muted md:hidden">LazyBro</p>;
}
