import type { ComponentType } from 'react';

/** Where a section sits in the admin "Advanced" page's menu, top to bottom. */
export type AdvancedGroup = 'general' | 'server' | 'sync' | 'ai' | 'mine';
export const ADVANCED_GROUPS: readonly AdvancedGroup[] = ['general', 'server', 'sync', 'ai', 'mine'];

export interface AdvancedSection {
  id: string;
  /** Menu label, already translated. */
  label: string;
  Component: ComponentType;
  /** Menu group; default `server`. */
  group?: AdvancedGroup;
}

const extra: AdvancedSection[] = [];

/** Extension point: a build that ships more settings (for example the Pro edition) adds its own section to the admin "Advanced" page. */
export function registerAdvancedSection(s: AdvancedSection): void {
  if (!extra.some((x) => x.id === s.id)) extra.push(s);
}
export const extraAdvancedSections = (): readonly AdvancedSection[] => extra;
