// Public-facing domains (website widgets reached by anonymous visitors).
// Kept in a dependency-free module so it can be imported from lightweight code
// such as the federation manifest. Re-exported by chat-tool-registry.ts.
export const PUBLIC_DOMAINS = ['alleracweb', 'openworld', 'academy', 'career'];

// Public domains that never get any tool: text-only chat. The skill's
// tool list is ignored for these (an empty skill_tools list would otherwise
// mean "unrestricted", see chat-tool-registry.ts).
export const TEXT_ONLY_PUBLIC_DOMAINS = ['alleracweb', 'academy', 'career'];

export function isPublicDomain(domain: string | null | undefined): boolean {
  return PUBLIC_DOMAINS.includes(domain ?? '');
}

export function isTextOnlyPublicDomain(domain: string | null | undefined): boolean {
  return TEXT_ONLY_PUBLIC_DOMAINS.includes(domain ?? '');
}
