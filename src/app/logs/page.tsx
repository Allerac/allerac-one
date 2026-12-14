import { requireAdmin } from '@/app/lib/domain-access';
import { MODELS } from '@/app/services/llm/models';
import { PUBLIC_DOMAINS } from '@/app/services/chat/chat-tool-registry';
import { filterEnabledDomainSlugs } from '@/modules/registry';
import { isUnitsViewEnabled } from '@/app/lib/units-inventory';
import LogsClient from './LogsClient';

export default async function LogsPage() {
  const user = await requireAdmin();

  return (
    <LogsClient
      userId={String(user.id)}
      MODELS={MODELS}
      defaultModel={MODELS[0]?.id ?? 'qwen2.5:3b'}
      // Hide the BOTS tab when no public bot's module is enabled in this Unit.
      showBotsTab={filterEnabledDomainSlugs(PUBLIC_DOMAINS).length > 0}
      // The UNITS tab exists only when ALLERAC_UNITS_VIEW_ENABLED is exactly "true"
      // (this page is already admin-only); the API enforces the same rule.
      showUnitsTab={isUnitsViewEnabled()}
    />
  );
}
