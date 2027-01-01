-- Migration 180: Career domain
-- Public assistant for Gianclaudio Carella's personal website.
--
-- The skill itself lives in skills/career.md (domain: career in its
-- frontmatter) and is synced and bound by SystemSkillsLoader on startup.
-- This migration only registers the domain.

INSERT INTO domains (slug, display_name, is_active, sort_order)
VALUES ('career', 'Career', true, 23)
ON CONFLICT (slug) DO NOTHING;
