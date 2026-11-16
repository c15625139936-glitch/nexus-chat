import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { SessionProvider } from "@/components/auth/SessionProvider";
import "./globals.css";

export const metadata: Metadata = {
  title: "Nexus Chat",
  description: "移动端一对一即时通信",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>
        {/* SessionProvider 是 Client Component — 负责浏览器端会话状态 */}
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
