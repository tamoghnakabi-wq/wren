'use client';

import { Check, Copy } from 'lucide-react';
import { memo, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isFileImage, safeHref } from '@/lib/markdown-rules';

// Agent output is untrusted: no raw HTML, links open in a new tab without referrer.

function CodePre({ children, className, ...props }: ComponentPropsWithoutRef<'pre'>) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const text = ref.current?.textContent ?? '';
    if (!text) return;
    navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };
  return (
    <div className="group/code relative my-2">
      <pre ref={ref} className={className} {...props}>
        {children}
      </pre>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? 'Copied' : 'Copy code'}
        title={copied ? 'Copied' : 'Copy code'}
        className="absolute top-2 right-2 inline-flex items-center gap-1 rounded-md border border-border bg-surface/90 px-2 py-1 text-[11px] font-medium text-muted opacity-0 shadow-xs backdrop-blur-xs transition-opacity group-hover/code:opacity-100 focus:opacity-100 hover:text-text"
      >
        {copied ? <Check className="h-3 w-3 text-success" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
        <span>{copied ? 'Copied' : 'Copy'}</span>
      </button>
    </div>
  );
}

const plugins = [remarkGfm];
const components: Components = {
  a: ({ href, children }) => (
    <a href={safeHref(href)} target="_blank" rel="noopener noreferrer nofollow">
      {children}
    </a>
  ),
  img: ({ src, alt }) => (isFileImage(src) ? <img src={src} alt={alt ?? ''} className="max-h-96 rounded-xl border border-border" /> : <span>[image: {alt}]</span>),
  pre: CodePre,
};

/**
 * Rendered again only when its text changes. A task's timeline re-renders on every live update (a streaming
 * answer sends many), and parsing each of its replies again each time blocked the page for up to ~90 ms per update
 * on a 4× slower CPU (150 replies): clicks waited.
 */
export const Markdown = memo(function Markdown({ children }: { children: string }) {
  return (
    <div className="prose-wren">
      <ReactMarkdown remarkPlugins={plugins} skipHtml components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
});
