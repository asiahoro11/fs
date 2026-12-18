import { useState } from 'react';
import { ADVANCED_GROUPS, type AdvancedGroup, type AdvancedSection } from './advancedSections';
import { useT, type Key } from './i18n';

const GROUP_LABEL: Record<AdvancedGroup, Key> = { general: 'advGroupGeneral', server: 'advGroupServer', sync: 'advGroupSync', ai: 'advGroupAi', mine: 'advGroupMine' };

/**
 * The admin "Advanced" page's layout: a menu of sections grouped by subject (general, server, cloud sync, AI assistant, the
 * administrator's own) beside the chosen section. On a narrow screen the menu sits above it.
 */
export function AdvancedNav({ sections, initial }: { sections: readonly AdvancedSection[]; initial?: string }) {
  const { t } = useT();
  const [id, setId] = useState(initial && sections.some((s) => s.id === initial) ? initial : sections[0]!.id);
  const cur = sections.find((s) => s.id === id) ?? sections[0]!;
  const groups = ADVANCED_GROUPS.map((g) => ({ g, items: sections.filter((s) => (s.group ?? 'server') === g) })).filter((x) => x.items.length > 0);
  return (
    <div className="adv-layout">
      <nav className="adv-nav" aria-label={t('adminAdvanced')}>
        {groups.map(({ g, items }) => (
          <div key={g} className="adv-group">
            {groups.length > 1 && <h2>{t(GROUP_LABEL[g])}</h2>}
            {items.map((s) => (
              <button key={s.id} type="button" aria-current={cur.id === s.id ? 'page' : undefined} className={cur.id === s.id ? 'active' : undefined} onClick={() => setId(s.id)}>
                {s.label}
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className="adv-content">
        <cur.Component />
      </div>
    </div>
  );
}
