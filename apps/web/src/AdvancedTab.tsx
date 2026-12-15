// COMMUNITY EDITION of apps/web/src/AdvancedTab.tsx, derived from the full edition's file (sha256 f0ce579e8b4595d7c4dfad38962e76cfb1965e19e27a0d9e054ae8219349cea5).
// tools/make-community.mjs refuses to run when that file has changed, so this one is reviewed whenever the original changes.
import { AdvancedNav } from './AdvancedNav';
import { extraAdvancedSections, type AdvancedSection } from './advancedSections';
import { useT } from './i18n';
import { MailTab } from './MailTab';

/** Admin "Advanced" page: server-level settings in one place (outgoing mail, and any section a build registers). */
export function AdvancedTab() {
  const { t } = useT();
  const sections: AdvancedSection[] = [{ id: 'smtp', group: 'server', label: t('adminMail'), Component: MailTab }, ...extraAdvancedSections()];
  return <AdvancedNav sections={sections} />;
}
