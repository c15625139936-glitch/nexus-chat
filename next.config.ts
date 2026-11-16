import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Next.js 16 新增：允许 127.0.0.1 跨源访问 dev 资源（浏览器直接用 IP 访问时需要）
  allowedDevOrigins: ['127.0.0.1'],
};

export default nextConfig;
