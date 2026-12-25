import {
  SECURITY_HEADERS,
  buildContentSecurityPolicy,
  getSecurityHeaders,
} from '@/app/lib/security-headers';

describe('security-headers', () => {
  it('returns all required HTTP security headers with expected values', () => {
    const headers = getSecurityHeaders();
    const map = new Map(headers.map((h) => [h.key, h.value]));

    expect(map.get('X-Content-Type-Options')).toBe('nosniff');
    expect(map.get('X-Frame-Options')).toBe('DENY');
    expect(map.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(map.get('Permissions-Policy')).toBe('camera=(), geolocation=(), microphone=()');
    expect(map.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
    expect(map.get('Content-Security-Policy')).toBe(buildContentSecurityPolicy());
    expect(SECURITY_HEADERS).toHaveLength(6);
  });

  it('builds a well-formed Content-Security-Policy with core directives', () => {
    const csp = buildContentSecurityPolicy();
    const directives = csp.split('; ').map((d) => d.trim());

    expect(directives.every((d) => d.length > 0)).toBe(true);
    expect(directives).toContain("default-src 'self'");
    expect(directives).toContain("frame-ancestors 'none'");
    expect(directives).toContain("base-uri 'self'");
    expect(directives).toContain("object-src 'none'");
    expect(directives).toContain("form-action 'self'");

    const scriptSrc = directives.find((d) => d.startsWith('script-src '));
    const styleSrc = directives.find((d) => d.startsWith('style-src '));
    const imgSrc = directives.find((d) => d.startsWith('img-src '));
    const fontSrc = directives.find((d) => d.startsWith('font-src '));

    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain("'unsafe-inline'");
    expect(styleSrc).toContain('https://fonts.googleapis.com');
    expect(imgSrc).toContain('data:');
    expect(imgSrc).toContain('blob:');
    expect(fontSrc).toContain('https://fonts.gstatic.com');
  });
});
