import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["unpdf", "@prisma/client"],
  poweredByHeader: false,
  compress: true,
  // Pull in only the parts of these libraries that are used.
  experimental: { useTypeScriptCli: false, optimizePackageImports: ["react-markdown", "remark-gfm"] },
};

export default nextConfig;
