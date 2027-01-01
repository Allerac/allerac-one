import { clippyModelId, DEFAULT_CLIPPY_MODEL, isV1ClippyEnabled } from '@/app/lib/v1-clippy';

describe('v1 clippy flag', () => {
  it('is off by default and only enabled when ALLERAC_V1_CLIPPY_ENABLED is exactly "true"', () => {
    expect(isV1ClippyEnabled({})).toBe(false);
    expect(isV1ClippyEnabled({ ALLERAC_V1_CLIPPY_ENABLED: 'false' })).toBe(false);
    expect(isV1ClippyEnabled({ ALLERAC_V1_CLIPPY_ENABLED: 'TRUE' })).toBe(false);
    expect(isV1ClippyEnabled({ ALLERAC_V1_CLIPPY_ENABLED: '1' })).toBe(false);
    expect(isV1ClippyEnabled({ ALLERAC_V1_CLIPPY_ENABLED: 'true' })).toBe(true);
  });

  it('selects the Clippy model, then the fallback model, then qwen2.5:3b', () => {
    expect(clippyModelId({})).toBe(DEFAULT_CLIPPY_MODEL);
    expect(clippyModelId({ ALLERAC_V1_FALLBACK_MODEL: 'llama3.2:latest' })).toBe('llama3.2:latest');
    expect(clippyModelId({
      ALLERAC_V1_CLIPPY_MODEL: 'qwen2.5:7b',
      ALLERAC_V1_FALLBACK_MODEL: 'llama3.2:latest',
    })).toBe('qwen2.5:7b');
    expect(clippyModelId({ ALLERAC_V1_CLIPPY_MODEL: 'bad model' })).toBe(DEFAULT_CLIPPY_MODEL);
  });
});
