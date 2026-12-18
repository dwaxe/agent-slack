import type { SlackMessageSummary } from "./messages.ts";
import type { DownloadResult } from "./files.ts";
import { renderSlackMessageAuthorContent, renderSlackMessageContent } from "./render.ts";
import { getNumber, getString, isRecord } from "../lib/object-type-guards.ts";
import { collectDirectMessageMentions, type MentionEvidence } from "./message-mentions.ts";
import { isUserId } from "./user-id.ts";

export type CompactSlackMessage = {
  channel_id: string;
  ts: string;
  thread_ts?: string;
  author?: { user_id?: string; bot_id?: string };
  content?: string;
  author_content?: string;
  reference_source?: {
    text: string;
    rich_text: unknown[];
    edited_ts: string | null;
    attachments: ReturnType<typeof projectAttachments>;
  };
  mention_evidence?: MentionEvidence;
  files?: {
    name?: string;
    mimetype?: string;
    mode?: string;
    path?: string;
    error?: string;
  }[];
  reactions?: {
    name: string;
    users: string[];
    count?: number;
  }[];
  forwarded_threads?: {
    url: string;
    thread_ts: string;
    channel_id?: string;
    reply_count?: number;
  }[];
};

export function toCompactMessage(
  msg: SlackMessageSummary,
  input?: {
    maxSnippetChars?: number;
    maxBodyChars?: number;
    includeReactions?: boolean;
    includeMentionMetadata?: boolean;
    includeContent?: boolean;
    includeReferenceSource?: boolean;
    downloadedPaths?: Record<string, DownloadResult>;
    includeUndownloadedFileMetadata?: boolean;
  },
): CompactSlackMessage {
  const maxBodyChars = input?.maxBodyChars ?? 8000;
  const includeContent = input?.includeContent !== false;
  const includeReactions = input?.includeReactions ?? false;
  const mentionEvidence = input?.includeMentionMetadata
    ? collectDirectMessageMentions(msg)
    : undefined;

  const content = includeContent
    ? compactBody(renderSlackMessageContent(msg), maxBodyChars)
    : undefined;
  const authorContent = includeContent
    ? compactBody(renderSlackMessageAuthorContent(msg), maxBodyChars)
    : undefined;

  const files = msg.files
    ?.map((f) => {
      const entry = input?.downloadedPaths?.[f.id];
      if (!entry) {
        return input?.includeUndownloadedFileMetadata
          ? { name: f.name, mimetype: f.mimetype, mode: f.mode }
          : null;
      }
      return entry.ok
        ? { name: f.name, mimetype: f.mimetype, mode: f.mode, path: entry.path }
        : {
            name: f.name,
            mimetype: f.mimetype,
            mode: f.mode,
            path: entry.path,
            error: entry.error,
          };
    })
    .filter((f): f is NonNullable<typeof f> => Boolean(f));

  return {
    channel_id: msg.channel_id,
    ts: msg.ts,
    thread_ts: msg.thread_ts ?? ((msg.reply_count ?? 0) > 0 ? msg.ts : undefined),
    author: msg.user || msg.bot_id ? { user_id: msg.user, bot_id: msg.bot_id } : undefined,
    content,
    author_content: authorContent,
    reference_source: input?.includeReferenceSource
      ? {
          text: msg.text,
          rich_text: Array.isArray(msg.blocks)
            ? msg.blocks.filter((block) => isRecord(block) && block.type === "rich_text")
            : [],
          edited_ts: msg.edited_ts ?? null,
          attachments: projectAttachments(msg.attachments),
        }
      : undefined,
    ...(mentionEvidence ? { mention_evidence: mentionEvidence } : {}),
    files: files && files.length > 0 ? files : undefined,
    reactions: includeReactions ? compactReactions(msg.reactions) : undefined,
    forwarded_threads: extractForwardedThreads(msg.attachments),
  };
}

function projectAttachments(attachments: unknown) {
  if (attachments === undefined || attachments === null) {
    return [];
  }
  if (!Array.isArray(attachments)) {
    return null;
  }
  return attachments.map((attachment) => {
    if (!isRecord(attachment)) {
      return null;
    }
    const { channel_id, ts, from_url, pretext, title_link, text, fallback, fields } = attachment;
    return {
      channel_id,
      ts,
      from_url,
      pretext,
      title_link,
      text,
      fallback,
      fields: Array.isArray(fields)
        ? fields.map((field) => (isRecord(field) ? { value: field.value } : null))
        : fields,
    };
  });
}

function compactBody(content: string, maxBodyChars: number): string | undefined {
  if (maxBodyChars >= 0 && content.length > maxBodyChars) {
    return `${content.slice(0, maxBodyChars)}\n…`;
  }
  return content || undefined;
}

export function compactReactions(
  reactions: unknown[] | undefined,
): { name: string; users: string[]; count?: number }[] | undefined {
  if (!Array.isArray(reactions) || reactions.length === 0) {
    return undefined;
  }
  const out: { name: string; users: string[]; count?: number }[] = [];
  for (const r of reactions) {
    if (!isRecord(r)) {
      continue;
    }
    const name = getString(r.name)?.trim() ?? "";
    if (!name) {
      continue;
    }
    const users = Array.isArray(r.users) ? r.users.map((u) => String(u)).filter(isUserId) : [];
    const count = typeof r.count === "number" && r.count !== users.length ? r.count : undefined;
    out.push({ name, users, count });
  }
  return out.length ? out : undefined;
}

export function extractForwardedThreads(attachments: unknown):
  | {
      url: string;
      thread_ts: string;
      channel_id?: string;
      reply_count?: number;
    }[]
  | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return undefined;
  }
  const out: {
    url: string;
    thread_ts: string;
    channel_id?: string;
    reply_count?: number;
  }[] = [];
  const seen = new Set<string>();
  for (const attachment of attachments) {
    if (!isRecord(attachment)) {
      continue;
    }
    const fromUrl = getString(attachment.from_url)?.trim();
    if (!fromUrl) {
      continue;
    }
    let parsed: URL;
    try {
      parsed = new URL(fromUrl);
    } catch {
      continue;
    }
    const threadTs = parsed.searchParams.get("thread_ts")?.trim();
    if (!threadTs || !/^\d{6,}\.\d{6}$/.test(threadTs)) {
      continue;
    }
    const channelId = parsed.searchParams.get("cid")?.trim();
    const replyCount = getNumber(attachment.reply_count);
    const key = `${fromUrl}::${threadTs}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      url: fromUrl,
      thread_ts: threadTs,
      channel_id: channelId || undefined,
      reply_count: replyCount,
    });
  }
  return out.length ? out : undefined;
}
