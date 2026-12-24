import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import React from 'react';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDate(date: string) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(date));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildHighlightRegex(query: string): RegExp | null {
  const trimmed = query.trim();
  if (trimmed.length < 2) return null;

  // 1. Exact phrase match
  const exactPattern = escapeRegExp(trimmed);

  // 2. Individual meaningful words (>= 2 chars)
  const words = trimmed
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
  const wordPatterns = words.length > 1 ? words.map(escapeRegExp) : [];

  // 3. Word-boundary tight subsequence for dropped-letter queries like "mrNin" -> "Monday Morning"
  const clean = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  let subseqPattern: string | null = null;
  if (clean.length >= 4 && clean.length <= 14) {
    subseqPattern = `\\b${clean.split('').join('[^\\n]{0,8}')}[a-z0-9]*`;
  }

  const branches = [exactPattern, ...wordPatterns];
  if (subseqPattern) branches.push(subseqPattern);

  try {
    return new RegExp(`(${branches.join('|')})`, 'gi');
  } catch {
    return null;
  }
}

function renderHighlightedSegment(
  segment: string,
  highlightRegex: RegExp | null,
  keyPrefix: string
): React.ReactNode {
  if (!segment || !highlightRegex) return segment;

  highlightRegex.lastIndex = 0;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;

  while ((m = highlightRegex.exec(segment)) !== null) {
    if (m[0].length === 0) {
      highlightRegex.lastIndex += 1;
      continue;
    }
    if (m.index > cursor) {
      nodes.push(segment.slice(cursor, m.index));
    }
    nodes.push(
      React.createElement(
        'mark',
        {
          key: `${keyPrefix}-hl-${m.index}`,
          className:
            'bg-white/18 text-white rounded-[4px] px-[2px] -mx-[1px] ring-1 ring-white/12',
        },
        m[0]
      )
    );
    cursor = m.index + m[0].length;
  }

  if (nodes.length === 0) return segment;
  if (cursor < segment.length) {
    nodes.push(segment.slice(cursor));
  }
  return nodes;
}

export function renderClickableAndMentionText(
  text: string,
  onUserClick?: (userId: string) => void,
  highlightQuery?: string
): React.ReactNode {
  if (!text) return '';

  const highlightRegex = highlightQuery ? buildHighlightRegex(highlightQuery) : null;

  // Match URL or Match Mentions: @[Name](mention:UUID)
  const regex = /(https?:\/\/[^\s]+)|@\[([^\]]+)\]\((?:mention:)?([a-zA-Z0-9\-_]+)\)/gi;

  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match;

  while ((match = regex.exec(text)) !== null) {
    const index = match.index;

    // Add preceding plain text
    if (index > lastIndex) {
      parts.push(
        renderHighlightedSegment(text.substring(lastIndex, index), highlightRegex, `seg-${index}`)
      );
    }

    const [, urlGroup, mentionNameGroup, mentionIdGroup] = match;

    if (urlGroup) {
      // It's a URL
      parts.push(
        React.createElement(
          'a',
          {
            key: index,
            href: urlGroup,
            target: "_blank",
            rel: "noopener noreferrer",
            className: "text-blue-400 hover:underline break-all select-text cursor-pointer",
            onClick: (e: any) => e.stopPropagation()
          },
          urlGroup
        )
      );
    } else if (mentionNameGroup && mentionIdGroup) {
      // It's a Mention
      parts.push(
        React.createElement(
          'span',
          {
            key: index,
            onClick: (e: any) => {
              e.stopPropagation();
              if (onUserClick) onUserClick(mentionIdGroup);
            },
            className: "text-blue-400 font-semibold hover:underline cursor-pointer inline align-baseline select-text"
          },
          renderHighlightedSegment(mentionNameGroup, highlightRegex, `mn-${index}`)
        )
      );
    }

    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(
      renderHighlightedSegment(text.substring(lastIndex), highlightRegex, `tail-${lastIndex}`)
    );
  }

  return parts.length > 0 ? parts : text;
}

export function extractMentionedUserIds(text: string): string[] {
  if (!text) return [];
  const regex = /@\[[^\]]+\]\((?:mention:)?([a-zA-Z0-9\-_]+)\)/gi;
  const ids: string[] = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) ids.push(match[1]);
  }
  return Array.from(new Set(ids));
}

export function stripMentionSyntax(text: string): string {
  if (!text) return '';
  return text.replace(/@\[([^\]]+)\]\((?:mention:)?([a-zA-Z0-9\-_]+)\)/gi, '$1');
}
