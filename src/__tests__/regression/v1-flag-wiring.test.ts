/** @jest-environment node */
/**
 * The V1 UI is wired only behind ALLERAC_V1_UI_ENABLED, and the hub keeps its
 * own AlleracTaskbar for the default (flag off) UI.
 */
import fs from 'fs';
import path from 'path';

const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');

describe('V1 UI flag wiring', () => {
  it('renders the V1 taskbar frame from the root layout only when the flag is on and the user is an admin', () => {
    const layout = read('src/app/layout.tsx');
    expect(layout).toContain('isV1UiEnabled() && user?.is_admin ? await loadV1DesktopData() : null');
    expect(layout).toContain('{v1Frame ? <V1AdminFrame data={v1Frame}>{children}</V1AdminFrame> : children}');
  });

  it('serves the V1 desktop on /hub only when the flag is on, and the current hub otherwise', () => {
    const hub = read('src/app/hub/page.tsx');
    expect(hub).toMatch(/if \(isV1UiEnabled\(\)\) \{\s*return <V1Desktop/);
    expect(hub).toContain('<HubClient');
  });

  it('keeps the agent page hidden when the flag is off', () => {
    const page = read('src/app/agents/[unit]/page.tsx');
    expect(page).toContain('if (!isV1UiEnabled()) notFound();');
  });
});
