/** @type {import('next').NextConfig} */
const nextConfig = {
  // Allow importing the plain Node reference modules when needed.
  serverExternalPackages: ["pg", "node:sqlite"],
  // Static assets from public/ are served as-is for the Node hosted server
  // and also by Next when using the publishable dashboard surface.
};

export default nextConfig;
