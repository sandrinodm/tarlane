import type { H } from '@/ui/document.ts';

import { Markdown, MarkdownParser } from 'effect/ui/html';
/**
 * Treat publisher-controlled HTML as text and make external image loads opt-in.
 */
export function readme(h: H, text: string) {
  if (!text.trim()) {
    return h.p.class('empty').children('No README published for this package.');
  }

  const parsed = MarkdownParser.parseMarkdownLenient(text, { islands: {}, inlineIslands: {} });
  return Markdown.view(h, parsed.document, {
    views: {
      Heading: (el, { level }, content) =>
        level === 1 ? el.h3.children(content) : el.h4.children(content),
      Image: (el, { url, alt }) =>
        url.startsWith('https://') && URL.canParse(url)
          ? el.a
              .attrs({ href: url, rel: 'noreferrer', target: '_blank' })
              .children(alt || 'Image', ' (open image)')
          : el.span.children(alt),
      Link: (el, { url }, content) =>
        Markdown.isAllowedUrl(url)
          ? el.a.attrs({ href: url, rel: 'noreferrer', target: '_blank' }).children(content)
          : el.span.children(content),
    },
  }).class('markdown');
}
