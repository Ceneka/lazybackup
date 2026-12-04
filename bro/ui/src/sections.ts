// The sections of the main screen, in navigation order.
//
// Extension point: to add a section, add an entry here, a case in
// SectionContent (screens/SectionContent.tsx), and an icon in Icons.tsx.
// The tab bar, sidebar, keyboard navigation and remembered choice pick it up.

export const SECTIONS = [
  { id: 'overview', label: 'Overview', icon: 'overview' },
  { id: 'own', label: 'My backups', icon: 'folder' },
  { id: 'settings', label: 'Settings', icon: 'settings' },
  { id: 'about', label: 'About', icon: 'about' },
] as const;

export type SectionId = (typeof SECTIONS)[number]['id'];
export type SectionIcon = (typeof SECTIONS)[number]['icon'];

export const DEFAULT_SECTION: SectionId = 'overview';
export const SECTION_STORAGE_KEY = 'lazybro.tab';

export function isSectionId(value: unknown): value is SectionId {
  return SECTIONS.some((section) => section.id === value);
}

/** The remembered section, or the default. Storage can be blocked: never throws. */
export function readStoredSection(): SectionId {
  try {
    const saved = window.localStorage.getItem(SECTION_STORAGE_KEY);
    return isSectionId(saved) ? saved : DEFAULT_SECTION;
  } catch {
    return DEFAULT_SECTION;
  }
}

export function storeSection(id: SectionId): void {
  try {
    window.localStorage.setItem(SECTION_STORAGE_KEY, id);
  } catch {
    /* remembering the section is a convenience only */
  }
}
