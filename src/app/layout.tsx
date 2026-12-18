import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "SafeFlow",
  description: "開発中です。安全を保証するものではありません。",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ja" className="h-full antialiased">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
