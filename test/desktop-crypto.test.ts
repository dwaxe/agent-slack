import { describe, expect, test } from "bun:test";
import { getSafeStoragePasswords } from "../src/auth/desktop-crypto.ts";
import { getUserAgent } from "../src/lib/version.ts";

describe("desktop Safe Storage keychain lookup", () => {
  test("macOS queries only Slack Safe Storage and short-circuits on first hit", () => {
    const calls: string[][] = [];
    const passwords = getSafeStoragePasswords("v10", {
      platform: "darwin",
      execFileSync: ((_cmd: string, args: string[]) => {
        calls.push(args);
        return "slack-secret\n";
      }) as never,
    });

    expect(passwords).toEqual(["slack-secret"]);
    expect(calls).toEqual([
      ["find-generic-password", "-w", "-s", "Slack Safe Storage", "-a", "Slack Key"],
    ]);
  });

  test("macOS falls back only within Slack Safe Storage and never queries Chrome or Chromium", () => {
    const calls: string[][] = [];
    expect(() =>
      getSafeStoragePasswords("v10", {
        platform: "darwin",
        execFileSync: ((_cmd: string, args: string[]) => {
          calls.push(args);
          throw new Error("not found");
        }) as never,
      }),
    ).toThrow("Could not read Safe Storage password from desktop keychain.");

    expect(calls).toEqual([
      ["find-generic-password", "-w", "-s", "Slack Safe Storage", "-a", "Slack Key"],
      ["find-generic-password", "-w", "-s", "Slack Safe Storage", "-a", "Slack App Store Key"],
      ["find-generic-password", "-w", "-s", "Slack Safe Storage"],
    ]);
  });
});

describe("desktop-Slack User-Agent", () => {
  test("sends a browser-like Slack desktop User-Agent", () => {
    const ua = getUserAgent();
    expect(ua).toContain("Mozilla/5.0");
    expect(ua).toContain("Slack/");
    expect(ua).toContain("Electron/");
    expect(ua).not.toContain("agent-slack/");
  });
});
