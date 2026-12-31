/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ["pg", "node:sqlite"]
};

export default nextConfig;
