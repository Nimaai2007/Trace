import type { Metadata, Viewport } from 'next';
import './fonts.css';
import './globals.css';
import { AuthProvider } from '@/context/AuthContext';
import { ServerWakeNotice } from '@/components/ui/server-wake-notice';

export const metadata: Metadata = {
  title: 'TRACE | Traceable Reasoning & Compliance Engine',
  description: 'Enterprise legal and compliance intelligence platform.',
  icons: {
    icon: '/trace-logo.png',
    apple: '/trace-logo.png',
  },
};

export const viewport: Viewport = {
  themeColor: '#F9F8F6',
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang='en' suppressHydrationWarning>
      <body className='min-h-screen antialiased' suppressHydrationWarning>
        <AuthProvider>
          {children}
          <ServerWakeNotice />
        </AuthProvider>
      </body>
    </html>
  );
}
