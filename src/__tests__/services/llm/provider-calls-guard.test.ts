/**
 * Every paid LLM call must be counted and priced (tokens_usage) and must pass
 * the domain spend caps. That only holds while calls go through
 * services/llm (LLMService, or recordLlmUsage for what it cannot do).
 *
 * This guard fails when a paid provider's address or SDK shows up anywhere
 * else. To add an exception, call the provider from services/llm instead; if
 * that is truly impossible, record the usage yourself and add the file below
 * with the reason.
 */
import fs from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..', '..', '..');

const PROVIDER_PATTERNS: Array<[string, RegExp]> = [
  ['Anthropic API', /api\.anthropic\.com/],
  ['OpenAI API', /api\.openai\.com/],
  ['Gemini API', /generativelanguage\.googleapis\.com/],
  ['GitHub Models API', /models\.inference\.ai\.azure\.com/],
  ['Anthropic SDK', /from ['"]@anthropic-ai\/sdk['"]/],
  ['OpenAI SDK', /from ['"]openai['"]/],
];

const ALLOWED: Record<string, string> = {
  // API key checks: list models, which costs nothing.
  'app/actions/api-keys.ts': 'free /models key check',
  'app/actions/setup-config.ts': 'free /models key check',
  // Benchmarks time raw provider streams; they record usage with recordLlmUsage.
  'app/api/benchmark/route.ts': 'records usage itself',
  'app/api/benchmark/vision/route.ts': 'records usage itself',
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourceFiles(full);
    }
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe('paid LLM providers are only called through services/llm', () => {
  const files = sourceFiles(SRC).map(file => ({
    file,
    relative: path.relative(SRC, file).split(path.sep).join('/'),
  }));

  test('scans the source tree', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  test('no provider address or SDK outside services/llm', () => {
    const violations: string[] = [];
    for (const { file, relative } of files) {
      if (relative.startsWith('app/services/llm/') || ALLOWED[relative]) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const [name, pattern] of PROVIDER_PATTERNS) {
        if (pattern.test(text)) violations.push(`${relative}: ${name}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('every exception still needs one', () => {
    const stale = Object.keys(ALLOWED).filter(relative => {
      const file = files.find(entry => entry.relative === relative);
      if (!file) return true;
      const text = fs.readFileSync(file.file, 'utf8');
      return !PROVIDER_PATTERNS.some(([, pattern]) => pattern.test(text));
    });
    expect(stale).toEqual([]);
  });
});
