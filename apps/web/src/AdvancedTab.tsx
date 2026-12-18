// COMMUNITY EDITION of apps/web/src/AdvancedTab.tsx, derived from the full edition's file (sha256 131403fa17f7be5c99c8d34cd7248c168132c269947417af18232ff87126ec7c).
// tools/make-community.mjs refuses to run when that file has changed, so this one is reviewed whenever the original changes.
import { AdvancedNav } from './AdvancedNav';
import { AppearanceTab } from './AppearanceTab';
import { extraAdvancedSections, type AdvancedSection } from './advancedSections';
import { useFeatures } from './features';
import { useT } from './i18n';
import { MailTab } from './MailTab';
import { OfficeSettingsTab } from './OfficeSettingsTab';
import { UpdateTab } from './UpdateTab';

/** Admin "Advanced" page: server-level settings in one place (appearance, outgoing mail, updates, and any section a build registers). */
export function AdvancedTab() {
  const { t } = useT();
  const features = useFeatures();
  const sections: AdvancedSection[] = [
    { id: 'branding', group: 'general', label: t('adminBranding'), Component: AppearanceTab },
    { id: 'smtp', group: 'general', label: t('adminMail'), Component: MailTab },
    { id: 'update', group: 'server', label: t('adminUpdate'), Component: UpdateTab },
    ...(features.office ? [{ id: 'office', group: 'server' as const, label: t('adminOffice'), Component: OfficeSettingsTab }] : []),
    ...extraAdvancedSections(),
  ];
  return <AdvancedNav sections={sections} />;
}
