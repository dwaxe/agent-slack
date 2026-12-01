import { asArray, getNumber, getString, isRecord } from "../lib/object-type-guards.ts";
import type { SlackApiClient } from "./client.ts";
import { compactReactions } from "./message-compact.ts";

type ReactionItem = {
  reactions: NonNullable<ReturnType<typeof compactReactions>>;
} & (
  | { type: "message"; channel_id: string; ts: string }
  | { type: "file"; file_id: string }
  | { type: "file_comment"; file_id: string; comment_id: string }
);

export async function fetchReactionsPage(
  client: Pick<SlackApiClient, "api" | "apiGet">,
  options: { teamId?: string; limit: number; cursor?: string; page?: number },
): Promise<{ items: ReactionItem[]; next_cursor?: string; next_page?: number }> {
  let { teamId } = options;
  if (!teamId) {
    const identity = await client.api("auth.test");
    const authTeamId = getString(identity.team_id);
    if (authTeamId?.startsWith("E") || identity.is_enterprise_install === true) {
      throw new Error("Organization credentials require --team-id <workspace-team-id>.");
    }
    teamId = authTeamId?.startsWith("T") ? authTeamId : undefined;
  }

  const response = await client.apiGet("reactions.list", {
    team_id: teamId,
    full: true,
    ...(options.page === undefined
      ? { limit: options.limit, cursor: options.cursor }
      : { count: options.limit, page: options.page }),
  });

  if (!Array.isArray(response.items)) {
    throw new Error("Slack reactions.list did not return an items array.");
  }

  const items: ReactionItem[] = [];
  for (const item of response.items as unknown[]) {
    if (!isRecord(item)) {
      continue;
    }
    const message = isRecord(item.message) ? item.message : undefined;
    const file = isRecord(item.file) ? item.file : undefined;
    const comment = isRecord(item.comment) ? item.comment : undefined;
    const fileId = getString(file?.id);
    const commentId = getString(comment?.id);
    if (item.type === "message") {
      const channelId = getString(item.channel);
      const ts = getString(message?.ts);
      if (channelId && ts) {
        items.push({
          type: "message",
          channel_id: channelId,
          ts,
          reactions: compactReactions(asArray(message?.reactions)) ?? [],
        });
      }
    } else if (item.type === "file" && fileId) {
      items.push({
        type: "file",
        file_id: fileId,
        reactions: compactReactions(asArray(file?.reactions)) ?? [],
      });
    } else if (item.type === "file_comment" && fileId && commentId) {
      items.push({
        type: "file_comment",
        file_id: fileId,
        comment_id: commentId,
        reactions: compactReactions(asArray(comment?.reactions)) ?? [],
      });
    }
  }

  const metadata = isRecord(response.response_metadata) ? response.response_metadata : undefined;
  const nextCursor = getString(metadata?.next_cursor)?.trim();
  if (nextCursor) {
    return { items, next_cursor: nextCursor };
  }
  const paging =
    options.cursor === undefined && isRecord(response.paging) ? response.paging : undefined;
  const page = getNumber(paging?.page);
  const pages = getNumber(paging?.pages);
  return page !== undefined && pages !== undefined && page < pages
    ? { items, next_page: page + 1 }
    : { items };
}
