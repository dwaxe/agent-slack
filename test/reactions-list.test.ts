import { afterEach, expect, mock, test } from "bun:test";
import { SlackApiClient } from "../src/slack/client.ts";
import { fetchReactionsPage } from "../src/slack/reactions.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("sends an authenticated GET with the selected workspace team and cursor", async () => {
  const fetchMock = mock(async (_url: string, _init: RequestInit) =>
    Response.json({ ok: true, items: [] }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const client = new SlackApiClient({ auth_type: "standard", token: "test-token" });

  await expect(
    fetchReactionsPage(client, { teamId: "T12345678", limit: 25, cursor: "a+b=" }),
  ).resolves.toEqual({ items: [] });

  const [rawUrl, request] = fetchMock.mock.calls[0]!;
  const url = new URL(rawUrl);
  expect(url.origin + url.pathname).toBe("https://slack.com/api/reactions.list");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    team_id: "T12345678",
    full: "true",
    limit: "25",
    cursor: "a+b=",
  });
  expect(request).toMatchObject({
    method: "GET",
    redirect: "error",
    headers: { Authorization: "Bearer test-token" },
    body: undefined,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("uses the authenticated workspace team and returns compact items and Slack's cursor", async () => {
  const api = mock(async (method: string) =>
    method === "auth.test"
      ? { team_id: "T12345678" }
      : {
          items: [
            {
              type: "message",
              channel: "C12345678",
              message: {
                ts: "1700000000.000001",
                text: "Omit message content",
                reactions: [{ name: "eyes", count: 3, users: ["U12345678"] }],
              },
            },
            {
              type: "file",
              file: { id: "F12345678", reactions: [{ name: "wave", users: ["U12345678"] }] },
            },
            { type: "file_comment", file: { id: "F12345678" }, comment: { id: "Fc12345678" } },
          ],
          response_metadata: { next_cursor: "next=" },
        },
  );

  await expect(fetchReactionsPage({ api, apiGet: api }, { limit: 100 })).resolves.toEqual({
    items: [
      {
        type: "message",
        channel_id: "C12345678",
        ts: "1700000000.000001",
        reactions: [{ name: "eyes", count: 3, users: ["U12345678"] }],
      },
      { type: "file", file_id: "F12345678", reactions: [{ name: "wave", users: ["U12345678"] }] },
      { type: "file_comment", file_id: "F12345678", comment_id: "Fc12345678", reactions: [] },
    ],
    next_cursor: "next=",
  });
  expect(api).toHaveBeenCalledWith("reactions.list", {
    team_id: "T12345678",
    full: true,
    limit: 100,
    cursor: undefined,
  });
});

test("returns and accepts legacy page numbers, including for an empty page", async () => {
  const api = mock(async () => ({ items: [], paging: { page: 2, pages: 3 } }));
  await expect(
    fetchReactionsPage({ api, apiGet: api }, { teamId: "T12345678", limit: 25, page: 2 }),
  ).resolves.toEqual({ items: [], next_page: 3 });
  expect(api).toHaveBeenCalledWith("reactions.list", {
    team_id: "T12345678",
    full: true,
    count: 25,
    page: 2,
  });
});

test("requires a workspace team ID for an organization credential", async () => {
  const api = mock(async () => ({ team_id: "E12345678" }));
  await expect(fetchReactionsPage({ api, apiGet: api }, { limit: 100 })).rejects.toThrow(
    "Organization credentials require --team-id",
  );
  expect(api).toHaveBeenCalledTimes(1);
});

test("keeps browser credentials in headers on the organization GET", async () => {
  const fetchMock = mock(async (_url: string, _init: RequestInit) =>
    Response.json({ ok: false, error: "not_allowed_token_type" }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const client = new SlackApiClient(
    { auth_type: "browser", xoxc_token: "browser-test", xoxd_cookie: "cookie-test" },
    { workspaceUrl: "https://grid.enterprise.slack.com" },
  );

  await expect(fetchReactionsPage(client, { teamId: "T12345678", limit: 100 })).rejects.toThrow(
    "not_allowed_token_type",
  );

  const [url, request] = fetchMock.mock.calls[0]!;
  expect(url).toBe(
    "https://grid.enterprise.slack.com/api/reactions.list?team_id=T12345678&full=true&limit=100",
  );
  expect(request).toMatchObject({
    method: "GET",
    headers: { Authorization: "Bearer browser-test", Cookie: "d=cookie-test" },
    body: undefined,
  });
});
