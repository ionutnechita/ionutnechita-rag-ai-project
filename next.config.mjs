/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    unoptimized: true,
  },
  serverExternalPackages: ['better-sqlite3', 'pdf.js-extract'],
};

export default nextConfig;
