import type { ComponentType } from 'react';

export interface AdvancedSection {
  id: string;
  /** Tab label, already translated. */
  label: string;
  Component: ComponentType;
}

const extra: AdvancedSection[] = [];

/** Extension point: a build that ships more settings (for example the Pro edition) adds its own section to the admin "Advanced" page. */
export function registerAdvancedSection(s: AdvancedSection): void {
  if (!extra.some((x) => x.id === s.id)) extra.push(s);
}
export const extraAdvancedSections = (): readonly AdvancedSection[] => extra;
