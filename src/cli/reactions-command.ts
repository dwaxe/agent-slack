import { InvalidArgumentError, Option, type Command } from "commander";
import { fetchReactionsPage } from "../slack/reactions.ts";
import type { CliContext } from "./context.ts";

function positiveInteger(value: string): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) {
    throw new InvalidArgumentError("Expected a positive integer.");
  }
  return number;
}

export function registerReactionsCommand({ program, ctx }: { program: Command; ctx: CliContext }) {
  program
    .command("reactions")
    .description("Read Slack reactions")
    .command("list")
    .description("List one page of items reacted to by the authenticated user")
    .option("--workspace <url>", "Workspace URL or unique selector")
    .option("--team-id <id>", "Workspace team ID (required with organization credentials)")
    .option("--limit <n>", "Slack page size", positiveInteger, 100)
    .addOption(new Option("--cursor <cursor>", "Continue from next_cursor").conflicts("page"))
    .option("--page <n>", "Continue from next_page for legacy pagination", positiveInteger)
    .action(
      async (options: {
        workspace?: string;
        teamId?: string;
        limit: number;
        cursor?: string;
        page?: number;
      }) => {
        try {
          if (options.teamId !== undefined && !/^T[A-Z0-9]+$/.test(options.teamId)) {
            throw new Error("--team-id must be a workspace ID beginning with T.");
          }
          const workspaceUrl = ctx.effectiveWorkspaceUrl(options.workspace);
          const result = await ctx.withAutoRefresh({
            workspaceUrl,
            work: async () => {
              const { client } = await ctx.getClientForWorkspace(workspaceUrl);
              const page = await fetchReactionsPage(client, options);
              return { ...page, routed_via_workspace_url: client.routedViaWorkspaceUrl };
            },
          });
          console.log(JSON.stringify(result, null, 2));
        } catch (error) {
          console.error(ctx.errorMessage(error));
          process.exitCode = 1;
        }
      },
    );
}
