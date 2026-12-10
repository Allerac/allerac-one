-- Academy tutor domain: lesson help for students of Allerac Academy
-- (academy.allerac.ai).
--
-- Reached only by a dedicated, non-admin service account that has no other
-- domain access, over the Control API (see docs/domains/expose-agent-to-website.md).
-- Text-only: no tools (see TEXT_ONLY_PUBLIC_DOMAINS in
-- src/app/services/chat/public-domains.ts).
--
-- The skill itself lives in skills/academy.md (domain: academy in its
-- frontmatter) and is synced and bound by SystemSkillsLoader on startup.
-- This migration only registers the domain.

INSERT INTO domains (slug, display_name, is_active, sort_order)
VALUES ('academy', 'Academy Tutor', true, 22)
ON CONFLICT (slug) DO NOTHING;
