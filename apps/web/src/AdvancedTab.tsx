// COMMUNITY EDITION of apps/web/src/AdvancedTab.tsx, derived from the full edition's file (sha256 4d233ff836e68f0db4f5f422e1c835bd630b7aff1174712be15154f8a091a3b9).
// tools/make-community.mjs refuses to run when that file has changed, so this one is reviewed whenever the original changes.
import { AdvancedNav } from './AdvancedNav';
import { AppearanceTab } from './AppearanceTab';
import { extraAdvancedSections, type AdvancedSection } from './advancedSections';
import { useT } from './i18n';
import { MailTab } from './MailTab';
import { UpdateTab } from './UpdateTab';

/** Admin "Advanced" page: server-level settings in one place (appearance, outgoing mail, updates, and any section a build registers). */
export function AdvancedTab() {
  const { t } = useT();
  const sections: AdvancedSection[] = [
    { id: 'branding', group: 'general', label: t('adminBranding'), Component: AppearanceTab },
    { id: 'smtp', group: 'general', label: t('adminMail'), Component: MailTab },
    { id: 'update', group: 'server', label: t('adminUpdate'), Component: UpdateTab },
    ...extraAdvancedSections(),
  ];
  return <AdvancedNav sections={sections} />;
}
