import type { Metadata, Viewport } from 'next';
import { Bricolage_Grotesque, Instrument_Sans, JetBrains_Mono } from 'next/font/google';
import './globals.css';
import './looks.css';
import { ThemeWatcher } from '@/components/theme-watcher';
import { SiteAnalytics } from '@/components/analytics';
import { PREFS_SCRIPT } from '@/lib/prefs';

// Instrument Sans for the interface and body text; Bricolage Grotesque (narrow, heavy) for headlines;
// JetBrains Mono only for commands and code.
const sans = Instrument_Sans({ subsets: ['latin'], variable: '--font-sans-face', display: 'swap' });
const display = Bricolage_Grotesque({ subsets: ['latin'], variable: '--font-display-face', display: 'swap', axes: ['opsz', 'wdth'] });
const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-mono-face', display: 'swap' });

export const metadata: Metadata = {
  title: { default: 'Wren — agents that get things done', template: '%s · Wren' },
  description: 'Personal AI agents that work on their own computer in the cloud or on your Mac and PC. Start tasks from your phone, approve what matters, get results while you are away.',
  applicationName: 'Wren',
  appleWebApp: { capable: true, title: 'Wren', statusBarStyle: 'default' },
  
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f4f4f3' },
    { media: '(prefers-color-scheme: dark)', color: '#000000' },
  ],
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning className={`${sans.variable} ${display.variable} ${mono.variable}`}>
      <head>
        {/* A plain inline script in <head> runs before the page is drawn (next/script's
            beforeInteractive is queued and runs after first paint, which flashed the wrong
            theme and expanded panes). */}
        <script id="wren-prefs" dangerouslySetInnerHTML={{ __html: PREFS_SCRIPT }} />
      </head>
      <body className="min-h-dvh bg-bg text-text">
        {/* The desktop app's window has no title bar on macOS: this strip is where it's dragged (globals.css). */}
        <div aria-hidden className="titlebar-drag" />
        <ThemeWatcher />
        <SiteAnalytics>{children}</SiteAnalytics>
      </body>
    </html>
  );
}
