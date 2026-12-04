import type { CliContext } from "./context.ts";
import {
  fetchMessage,
  fetchThread,
  fetchChannelHistory,
  toCompactMessage,
  type CompactSlackMessage,
} from "../slack/messages.ts";
import { pruneEmpty } from "../lib/compact-json.ts";
import { parseMsgTarget } from "./targets.ts";
import { resolveChannelId } from "../slack/channels.ts";
import { downloadMessageFiles } from "./message-file-downloads.ts";
import { warnOnTruncatedSlackUrl } from "./message-url-warning.ts";
import { getThreadSummary, toThreadListMessage } from "./message-thread-info.ts";
import type { MessageCommandOptions } from "./message-actions.ts";
import {
  parseLimit,
  parseReactionFilters,
  requireOldestWhenReactionFiltersUsed,
} from "./message-actions.ts";
import {
  collectReferencedUserIds,
  resolveUsersById,
  toReferencedUsers,
} from "../slack/user-cache.ts";
import { isRecord } from "../lib/object-type-guards.ts";
import { isUserId } from "../slack/user-id.ts";

const CANONICAL_MESSAGE_TS = /^\d+\.\d{6}$/;
const CANONICAL_BOT_ID = /^B[A-Z0-9]{8,}$/;

function toMetadataOnlyListMessage(message: CompactSlackMessage): Record<string, unknown> {
  if (!CANONICAL_MESSAGE_TS.test(message.ts)) {
    throw new Error("Metadata-only message is missing its validated canonical timestamp");
  }
  const { author } = message;
  if (
    !author ||
    (author.user_id !== undefined && !isUserId(author.user_id)) ||
    (author.bot_id !== undefined && !CANONICAL_BOT_ID.test(author.bot_id)) ||
    (author.user_id === undefined && author.bot_id === undefined)
  ) {
    throw new Error("Metadata-only message is missing its validated author identity");
  }
  return {
    ts: message.ts,
    author,
    mention_evidence: message.mention_evidence,
  };
}

function pruneMessageListPayload(
  payload: Record<string, unknown>,
  includeMentionMetadata: boolean,
): Record<string, unknown> {
  const pruned = pruneEmpty(payload) as Record<string, unknown>;
  if (!includeMentionMetadata) {
    return pruned;
  }

  const sourceMessages = Array.isArray(payload.messages) ? payload.messages : [];
  if (sourceMessages.length === 0) {
    return pruned;
  }
  const outputMessages = pruned.messages;
  if (!Array.isArray(outputMessages) || outputMessages.length !== sourceMessages.length) {
    throw new Error("Mention evidence could not be preserved in message list output");
  }
  for (const [index, sourceMessage] of sourceMessages.entries()) {
    const outputMessage = outputMessages[index];
    const mentionEvidence = isRecord(sourceMessage) ? sourceMessage.mention_evidence : undefined;
    if (!isRecord(mentionEvidence) || !isRecord(outputMessage)) {
      throw new Error("Mention evidence could not be preserved in message list output");
    }
    outputMessage.mention_evidence = mentionEvidence;
    if (isRecord(sourceMessage) && sourceMessage.reference_source) {
      outputMessage.reference_source = sourceMessage.reference_source;
    }
  }
  return pruned;
}

export async function handleMessageGet(input: {
  ctx: CliContext;
  targetInput: string;
  options: MessageCommandOptions;
}): Promise<Record<string, unknown>> {
  const target = parseMsgTarget(input.targetInput);
  if (target.kind === "user") {
    throw new Error(
      "message get does not support user ID targets. Use a channel name, channel ID, or message URL.",
    );
  }
  const workspaceUrl = input.ctx.effectiveWorkspaceUrl(input.options.workspace);

  return input.ctx.withAutoRefresh({
    workspaceUrl: target.kind === "url" ? target.ref.workspace_url : workspaceUrl,
    work: async () => {
      if (target.kind === "url") {
        const { ref } = target;
        warnOnTruncatedSlackUrl(ref);
        const { client, auth } = await input.ctx.getClientForWorkspace(ref.workspace_url);
        const includeReactions = Boolean(input.options.includeReactions);
        const msg = await fetchMessage(client, { ref, includeReactions });
        const thread = await getThreadSummary(client, { channelId: ref.channel_id, msg });
        const downloadedPaths = await downloadMessageFiles({ auth, messages: [msg] });
        const maxBodyChars = Number.parseInt(input.options.maxBodyChars, 10);
        const referencedUserIds = collectReferencedUserIds([msg], {
          includeReactions,
        });
        const usersById =
          input.options.resolveUsers || input.options.refreshUsers
            ? await resolveUsersById({
                client,
                workspaceUrl: ref.workspace_url,
                userIds: referencedUserIds,
                forceRefresh: Boolean(input.options.refreshUsers),
              })
            : new Map();
        const message = toCompactMessage(msg, {
          maxBodyChars,
          includeReactions,
          downloadedPaths,
        });
        return pruneEmpty({
          message,
          thread,
          referenced_users: toReferencedUsers(referencedUserIds, usersById),
        }) as Record<string, unknown>;
      }

      const ts = input.options.ts?.trim();
      if (!ts) {
        throw new Error('When targeting a channel, you must pass --ts "<seconds>.<micros>"');
      }

      await input.ctx.assertWorkspaceSpecifiedForChannelNames({
        workspaceUrl,
        channels: [target.channel],
      });

      const includeReactions = Boolean(input.options.includeReactions);
      const { client, auth, workspace_url } = await input.ctx.getClientForWorkspace(workspaceUrl);
      const channelId = await resolveChannelId(client, target.channel);
      const ref = {
        workspace_url: workspace_url ?? workspaceUrl ?? "",
        channel_id: channelId,
        message_ts: ts,
        thread_ts_hint: input.options.threadTs?.trim() || undefined,
        raw: input.targetInput,
      };

      const msg = await fetchMessage(client, { ref, includeReactions });
      const thread = await getThreadSummary(client, { channelId, msg });
      const downloadedPaths = await downloadMessageFiles({ auth, messages: [msg] });
      const maxBodyChars = Number.parseInt(input.options.maxBodyChars, 10);
      const referencedUserIds = collectReferencedUserIds([msg], {
        includeReactions,
      });
      const usersById =
        input.options.resolveUsers || input.options.refreshUsers
          ? await resolveUsersById({
              client,
              workspaceUrl: ref.workspace_url,
              userIds: referencedUserIds,
              forceRefresh: Boolean(input.options.refreshUsers),
            })
          : new Map();
      const message = toCompactMessage(msg, {
        maxBodyChars,
        includeReactions,
        downloadedPaths,
      });
      return pruneEmpty({
        message,
        thread,
        referenced_users: toReferencedUsers(referencedUserIds, usersById),
      }) as Record<string, unknown>;
    },
  });
}

export async function handleMessageList(input: {
  ctx: CliContext;
  targetInput: string;
  options: MessageCommandOptions;
}): Promise<Record<string, unknown>> {
  const target = parseMsgTarget(input.targetInput);
  if (target.kind === "user") {
    throw new Error(
      "message list does not support user ID targets. Use a channel name, channel ID, or message URL.",
    );
  }
  const workspaceUrl = input.ctx.effectiveWorkspaceUrl(input.options.workspace);
  const metadataOnly = Boolean(input.options.metadataOnly);
  if (metadataOnly && input.options.includeReactions) {
    throw new Error("--metadata-only cannot be combined with --include-reactions");
  }
  if (metadataOnly && (input.options.resolveUsers || input.options.refreshUsers)) {
    throw new Error("--metadata-only cannot be combined with user resolution options");
  }
  const download = !metadataOnly && input.options.download !== false;

  return input.ctx.withAutoRefresh({
    workspaceUrl: target.kind === "url" ? target.ref.workspace_url : workspaceUrl,
    work: async () => {
      const withReactions = parseReactionFilters(input.options.withReaction);
      const withoutReactions = parseReactionFilters(input.options.withoutReaction);
      const hasReactionFilters = withReactions.length > 0 || withoutReactions.length > 0;

      if (target.kind === "url") {
        if (hasReactionFilters) {
          throw new Error(
            "Reaction filters are only supported for channel history mode (not message URL thread mode)",
          );
        }
        const { ref } = target;
        warnOnTruncatedSlackUrl(ref);
        const { client, auth } = await input.ctx.getClientForWorkspace(ref.workspace_url);
        const includeReactions = Boolean(input.options.includeReactions);
        const includeMentionMetadata = Boolean(
          input.options.includeMentionMetadata || metadataOnly,
        );
        const rootTs = metadataOnly
          ? (ref.thread_ts_hint ?? ref.message_ts)
          : await (async () => {
              const msg = await fetchMessage(client, {
                ref,
                includeReactions,
                fetchFileInfo: download,
              });
              return msg.thread_ts ?? msg.ts;
            })();
        const threadMessages = await fetchThread(client, {
          channelId: ref.channel_id,
          threadTs: rootTs,
          includeReactions,
          requireComplete: includeMentionMetadata,
          includeFiles: !metadataOnly,
          renderMarkdown: !metadataOnly,
          fetchFileInfo: download,
        });
        const downloadedPaths = await downloadMessageFiles({
          auth,
          messages: threadMessages,
          download,
        });
        const maxBodyChars = Number.parseInt(input.options.maxBodyChars, 10);
        const referencedUserIds = metadataOnly
          ? []
          : collectReferencedUserIds(threadMessages, { includeReactions });
        const usersById =
          input.options.resolveUsers || input.options.refreshUsers
            ? await resolveUsersById({
                client,
                workspaceUrl: ref.workspace_url,
                userIds: referencedUserIds,
                forceRefresh: Boolean(input.options.refreshUsers),
              })
            : new Map();
        const messages = threadMessages.map((m) => {
          const compact = toCompactMessage(m, {
            maxBodyChars,
            includeReactions,
            includeMentionMetadata,
            includeContent: !metadataOnly,
            includeReferenceSource: !metadataOnly && includeMentionMetadata && maxBodyChars === -1,
            downloadedPaths,
            includeUndownloadedFileMetadata: !metadataOnly && !download,
          });
          return metadataOnly ? toMetadataOnlyListMessage(compact) : toThreadListMessage(compact);
        });
        return pruneMessageListPayload(
          {
            messages,
            metadata_only: metadataOnly ? true : undefined,
            thread_complete: includeMentionMetadata ? true : undefined,
            referenced_users: metadataOnly
              ? undefined
              : toReferencedUsers(referencedUserIds, usersById),
          },
          includeMentionMetadata,
        );
      }

      const { client, auth, workspace_url } = await input.ctx.getClientForWorkspace(workspaceUrl);

      await input.ctx.assertWorkspaceSpecifiedForChannelNames({
        workspaceUrl,
        channels: [target.channel],
      });

      const channelId = await resolveChannelId(client, target.channel);

      const threadTs = input.options.threadTs?.trim();
      const ts = input.options.ts?.trim();

      // No thread specifier → list recent channel messages
      if (!threadTs && !ts) {
        const includeReactions = Boolean(input.options.includeReactions);
        const includeMentionMetadata = Boolean(
          input.options.includeMentionMetadata || metadataOnly,
        );
        const limit = parseLimit(input.options.limit);
        const oldest = requireOldestWhenReactionFiltersUsed({
          oldest: input.options.oldest,
          withReactions,
          withoutReactions,
        });
        const channelMessages = await fetchChannelHistory(client, {
          channelId,
          limit,
          latest: input.options.latest?.trim(),
          oldest,
          includeReactions: includeReactions || hasReactionFilters,
          withReactions,
          withoutReactions,
          includeFiles: !metadataOnly,
          renderMarkdown: !metadataOnly,
          fetchFileInfo: download,
        });
        const downloadedPaths = await downloadMessageFiles({
          auth,
          messages: channelMessages,
          download,
        });
        const maxBodyChars = Number.parseInt(input.options.maxBodyChars, 10);
        const referencedUserIds = metadataOnly
          ? []
          : collectReferencedUserIds(channelMessages, { includeReactions });
        const usersById =
          input.options.resolveUsers || input.options.refreshUsers
            ? await resolveUsersById({
                client,
                workspaceUrl: workspace_url ?? workspaceUrl ?? "",
                userIds: referencedUserIds,
                forceRefresh: Boolean(input.options.refreshUsers),
              })
            : new Map();
        const messages = channelMessages.map((m) => {
          const compact = toCompactMessage(m, {
            maxBodyChars,
            includeReactions,
            includeMentionMetadata,
            includeContent: !metadataOnly,
            downloadedPaths,
            includeUndownloadedFileMetadata: !metadataOnly && !download,
          });
          return metadataOnly ? toMetadataOnlyListMessage(compact) : compact;
        });
        return pruneMessageListPayload(
          {
            channel_id: metadataOnly ? undefined : channelId,
            messages,
            metadata_only: metadataOnly ? true : undefined,
            referenced_users: metadataOnly
              ? undefined
              : toReferencedUsers(referencedUserIds, usersById),
          },
          includeMentionMetadata,
        );
      }

      if (hasReactionFilters) {
        throw new Error(
          "Reaction filters are only supported for channel history mode (without --thread-ts/--ts)",
        );
      }

      const rootTs =
        threadTs ??
        (await (async () => {
          const ref = {
            workspace_url: workspace_url ?? workspaceUrl ?? "",
            channel_id: channelId,
            message_ts: ts!,
            raw: input.targetInput,
          };
          const includeReactions = Boolean(input.options.includeReactions);
          const msg = await fetchMessage(client, {
            ref,
            includeReactions,
            includeFiles: !metadataOnly,
            renderMarkdown: !metadataOnly,
            fetchFileInfo: download,
          });
          return msg.thread_ts ?? msg.ts;
        })());

      const includeReactions = Boolean(input.options.includeReactions);
      const includeMentionMetadata = Boolean(input.options.includeMentionMetadata || metadataOnly);
      const threadMessages = await fetchThread(client, {
        channelId,
        threadTs: rootTs,
        includeReactions,
        requireComplete: includeMentionMetadata,
        includeFiles: !metadataOnly,
        renderMarkdown: !metadataOnly,
        fetchFileInfo: download,
      });
      const downloadedPaths = await downloadMessageFiles({
        auth,
        messages: threadMessages,
        download,
      });
      const maxBodyChars = Number.parseInt(input.options.maxBodyChars, 10);
      const referencedUserIds = metadataOnly
        ? []
        : collectReferencedUserIds(threadMessages, { includeReactions });
      const usersById =
        input.options.resolveUsers || input.options.refreshUsers
          ? await resolveUsersById({
              client,
              workspaceUrl: workspace_url ?? workspaceUrl ?? "",
              userIds: referencedUserIds,
              forceRefresh: Boolean(input.options.refreshUsers),
            })
          : new Map();
      const messages = threadMessages.map((m) => {
        const compact = toCompactMessage(m, {
          maxBodyChars,
          includeReactions,
          includeMentionMetadata,
          includeContent: !metadataOnly,
          includeReferenceSource: !metadataOnly && includeMentionMetadata && maxBodyChars === -1,
          downloadedPaths,
          includeUndownloadedFileMetadata: !metadataOnly && !download,
        });
        return metadataOnly ? toMetadataOnlyListMessage(compact) : toThreadListMessage(compact);
      });
      return pruneMessageListPayload(
        {
          messages,
          metadata_only: metadataOnly ? true : undefined,
          thread_complete: includeMentionMetadata ? true : undefined,
          referenced_users: metadataOnly
            ? undefined
            : toReferencedUsers(referencedUserIds, usersById),
        },
        includeMentionMetadata,
      );
    },
  });
}
