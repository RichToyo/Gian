import { CompanyImSettingsPage } from './CompanyImSettingsPage.js';

/**
 * Settings › Company IM (v0.8.2 WS-3c): the registry page, a Form page. The
 * shell draws the title and description; the page is its Sections.
 */
export function CompanyImSettingsItem() {
  return (
    <div className="coim-item" data-testid="settings8-company-im">
      <CompanyImSettingsPage />
    </div>
  );
}
