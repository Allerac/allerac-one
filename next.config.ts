import type { NextConfig } from "next";
import createNextIntlPlugin from 'next-intl/plugin';
import { getSecurityHeaders } from './src/app/lib/security-headers';

const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const nextConfig: NextConfig = {
  output: "standalone",
  async headers() {
    return [
      {
        source: '/:path*',
        headers: getSecurityHeaders(),
      },
      {
        source: '/join/private',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
      {
        // Placed after the global rule so it overrides the default Referrer-Policy.
        source: '/api/v1/private/invites/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
      {
        // Prevent invite/reset links returned by admin member endpoints from being cached or leaked.
        source: '/api/v1/private/members/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ];
  },
  reactCompiler: true,
  // Skip type-checking and linting during Docker build — these run in dev/CI, not prod builds
  typescript: { ignoreBuildErrors: true },
  turbopack: {
    root: process.cwd(),
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '10mb',
    },
  },
  serverExternalPackages: ['imapflow', 'nodemailer', 'mailparser'],
  // Next.js standalone file tracing misses .mjs files from ESM-only packages.
  outputFileTracingIncludes: {
    '/**': [
      './node_modules/imapflow/**',
      './node_modules/nodemailer/**',
      './node_modules/mailparser/**',
      './node_modules/generator-function/**',
      './node_modules/jose/**',
      './node_modules/nanoid/**',
      './node_modules/got/**',
      './node_modules/@sindresorhus/**',
      './node_modules/@szmarczak/**',
      './node_modules/cacheable-lookup/**',
      './node_modules/cacheable-request/**',
      './node_modules/decompress-response/**',
      './node_modules/form-data-encoder/**',
      './node_modules/get-stream/**',
      './node_modules/http2-wrapper/**',
      './node_modules/lowercase-keys/**',
      './node_modules/mimic-response/**',
      './node_modules/normalize-url/**',
      './node_modules/p-cancelable/**',
      './node_modules/quick-lru/**',
      './node_modules/responselike/**',
      './node_modules/eta/**',
    ],
  },
};

export default withNextIntl(nextConfig);
