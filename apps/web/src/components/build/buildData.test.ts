import { expect, it } from "vitest";
import { buildPollMs } from "./buildData";
import type { Build } from "./types";

function build(fields: Partial<Build>): Build {
  return {
    status: "finalized",
    conclusion: "changes",
    superseded: false,
    ...fields,
  } as Build;
}

it("polls builds with work left every 8 seconds", () => {
  expect(buildPollMs(undefined)).toBe(8000);
  expect(buildPollMs(build({ status: "pending", conclusion: null }))).toBe(
    8000,
  );
  expect(buildPollMs(build({ conclusion: "changes" }))).toBe(8000);
});

it("polls finished builds every minute", () => {
  expect(buildPollMs(build({ conclusion: "approved" }))).toBe(60_000);
  expect(buildPollMs(build({ conclusion: "rejected" }))).toBe(60_000);
  expect(buildPollMs(build({ conclusion: "no_changes" }))).toBe(60_000);
  expect(buildPollMs(build({ superseded: true }))).toBe(60_000);
  expect(buildPollMs(build({ status: "expired" }))).toBe(60_000);
});
