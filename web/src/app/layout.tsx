import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PredPoach case desk",
  description: "Internal case desk. Authorized team members only.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
