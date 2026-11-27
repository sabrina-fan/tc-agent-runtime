import type { NextConfig } from 'next';

const config: NextConfig = {
  basePath: '/apps/2-1',
  output: 'standalone',
  turbopack: { root: import.meta.dirname },
  poweredByHeader: false,
  devIndicators: false,
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Frame-Options', value: 'DENY' },
      ],
    }];
  },
};

export default config;
