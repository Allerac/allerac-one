import { notFound } from 'next/navigation';
import { requireAdmin } from '@/app/lib/domain-access';
import { isV1NewUnitEnabled, isV1UiEnabled } from '@/app/lib/v1-ui';
import {
  readUnitsInventory,
  serverDisplayName,
  snapshotAgeMs,
} from '@/app/lib/units-inventory';
import { parseAllowedDetectDomains } from '@/app/lib/v1-new-unit';
import { isPrivateUnitsEnabled } from '@/app/lib/v2-private-units';
import { formatAge } from '@/app/components/v1/v1-format';
import V1NewUnit from '@/app/components/v1/V1NewUnit';

export const dynamic = 'force-dynamic';

export default async function NewUnitPage() {
  if (!isV1UiEnabled() || !isV1NewUnitEnabled()) notFound();
  await requireAdmin();

  const inventoryResult = await readUnitsInventory();
  const allowedDomains = parseAllowedDetectDomains();
  const defaultDomain = allowedDomains[0] ?? 'allerac.ai';

  if (!inventoryResult.available) {
    return (
      <V1NewUnit
        serverName={serverDisplayName(null) ?? 'this server'}
        snapshotAvailable={false}
        snapshotAgeLabel={null}
        existingSlugs={[]}
        existingHostnames={[]}
        usedPorts={[]}
        defaultDomain={defaultDomain}
        privateUnitsEnabled={isPrivateUnitsEnabled()}
      />
    );
  }

  const { inventory } = inventoryResult;
  const existingSlugs = inventory.units.map((u) => u.name);
  const existingHostnames = inventory.units
    .map((u) => u.hostname)
    .filter((h): h is string => typeof h === 'string' && h.length > 0);
  const usedPorts = inventory.units
    .map((u) => u.appPort)
    .filter((p): p is number => typeof p === 'number');

  return (
    <V1NewUnit
      serverName={serverDisplayName(inventory.server) ?? 'this server'}
      snapshotAvailable={true}
      snapshotAgeLabel={formatAge(snapshotAgeMs(inventory.generatedAt))}
      existingSlugs={existingSlugs}
      existingHostnames={existingHostnames}
      usedPorts={usedPorts}
      defaultDomain={defaultDomain}
        privateUnitsEnabled={isPrivateUnitsEnabled()}
    />
  );
}
