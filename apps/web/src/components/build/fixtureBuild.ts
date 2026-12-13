import { conclude } from "@stateofpixel/backend/conclude";
import type { Id } from "@stateofpixel/backend/dataModel";
import { useMemo, useState } from "react";
import type { DiffStatus, ReviewState } from "../ui";
import { BUILD_DATA, type BuildData, NEXT_STATE } from "./buildData";
import type { Build, Snapshot } from "./types";

const SIZE = { width: 600, height: 375 };
const MINUTE_MS = 60 * 1000;

export type FixtureSnapshot = {
  id: string;
  name: string;
  diffStatus: DiffStatus;
  reviewState: ReviewState;
  diffPixels?: number;
  browser?: string;
  unstable?: boolean;
  size?: { width: number; height: number };
  image: string | null;
  baselineImage: string | null;
  diffImage: string | null;
};

export type BuildFixture = {
  build: Omit<
    Build,
    | "counts"
    | "conclusion"
    | "buildId"
    | "createdAt"
    | "finalizedAt"
    | "browsers"
    | "buildAction"
  >;
  snapshots: FixtureSnapshot[];
  reviewer: string;
};

export function changed(
  id: string,
  name: string,
  diffPixels: number,
  reviewState: ReviewState = "pending",
): FixtureSnapshot {
  return {
    id,
    name,
    diffStatus: "changed",
    reviewState,
    diffPixels,
    image: `/demo/${id}-new.png`,
    baselineImage: `/demo/${id}-base.png`,
    diffImage: `/demo/${id}-diff.png`,
  };
}

export function unchanged(
  id: string,
  name: string,
  image: string,
): FixtureSnapshot {
  return {
    id,
    name,
    diffStatus: "unchanged",
    reviewState: "none",
    image,
    baselineImage: image,
    diffImage: null,
  };
}

function toImage(url: string | null, size = SIZE) {
  return url === null ? null : { url, ...size };
}

function diffRatio(snapshot: FixtureSnapshot) {
  const { width, height } = snapshot.size ?? SIZE;
  return snapshot.diffPixels === undefined
    ? null
    : snapshot.diffPixels / (width * height);
}

function countSnapshots(snapshots: FixtureSnapshot[]): Build["counts"] {
  const counts = {
    unchanged: 0,
    changed: 0,
    added: 0,
    removed: 0,
    failed: 0,
    pending: 0,
    approved: 0,
    rejected: 0,
  };
  for (const snapshot of snapshots) {
    counts[snapshot.diffStatus]++;
    if (snapshot.reviewState !== "none") {
      counts[snapshot.reviewState]++;
    }
  }
  return counts;
}

export function useFixtureBuild(fixture: BuildFixture): {
  build: Build;
  data: BuildData;
} {
  const [createdAt] = useState(
    () => Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS - 5 * MINUTE_MS,
  );
  const [reviews, setReviews] = useState<
    Record<
      string,
      {
        state: ReviewState;
        comment: string | null;
        reviewedAt: number;
        batch: boolean;
      }
    >
  >({});

  const [buildAction, setBuildAction] = useState<"approve" | "reject" | null>(
    null,
  );
  const [comments, setComments] = useState<
    Record<string, Snapshot["comments"]>
  >({});
  const addComment = (snapshotId: string, body: string) =>
    setComments((current) => ({
      ...current,
      [snapshotId]: [
        ...(current[snapshotId] ?? []),
        {
          id: `${snapshotId}-${Date.now()}`,
          action: null,
          login: fixture.reviewer,
          body,
          createdAt: Date.now(),
        },
      ],
    }));
  const snapshots = fixture.snapshots.map((snapshot) => ({
    ...snapshot,
    reviewState: reviews[snapshot.id]?.state ?? snapshot.reviewState,
    comment: reviews[snapshot.id]?.comment ?? null,
    reviewedAt: reviews[snapshot.id]?.reviewedAt ?? createdAt,
  }));
  const counts = countSnapshots(snapshots);
  const groups = useMemo(() => {
    const list = (diffStatus: DiffStatus) => ({
      results: fixture.snapshots
        .filter((snapshot) => snapshot.diffStatus === diffStatus)
        .map((snapshot) => ({
          id: snapshot.id as Id<"snapshots">,
          name: snapshot.name,
          diffStatus: snapshot.diffStatus,
          reviewState: reviews[snapshot.id]?.state ?? snapshot.reviewState,
          diffRatio: diffRatio(snapshot),
          browser: snapshot.browser ?? null,
          unstable: snapshot.unstable ?? false,
        })),
      status: "Exhausted" as const,
      loadMore: () => {},
    });
    return {
      changed: list("changed"),
      added: list("added"),
      removed: list("removed"),
      failed: list("failed"),
      unchanged: list("unchanged"),
    };
  }, [fixture.snapshots, reviews]);
  const build: Build = {
    ...fixture.build,
    buildId: `fixture-${fixture.build.number}` as Id<"builds">,
    counts,
    conclusion: fixture.build.storageBlocked ? "changes" : conclude(counts),
    createdAt,
    finalizedAt: createdAt + MINUTE_MS,
    browsers: [
      ...new Set(snapshots.flatMap((snapshot) => snapshot.browser ?? [])),
    ].sort(),
    buildAction,
  };

  const data: BuildData = {
    ...BUILD_DATA,
    useSnapshotGroups: () => groups,
    useSnapshot: ({ snapshotId }): Snapshot | null => {
      const snapshot = snapshots.find((item) => item.id === snapshotId);
      if (snapshot === undefined) {
        return null;
      }
      return {
        id: snapshot.id as Id<"snapshots">,
        buildId: build.buildId,
        name: snapshot.name,
        diffStatus: snapshot.diffStatus,
        reviewState: snapshot.reviewState,
        diffRatio: diffRatio(snapshot),
        diffPixels: snapshot.diffPixels ?? null,
        metadata: {},
        image: toImage(snapshot.image, snapshot.size),
        baselineImage: toImage(snapshot.baselineImage, snapshot.size),
        diffImage: toImage(snapshot.diffImage, snapshot.size),
        lastReview:
          snapshot.reviewState === "approved" ||
          snapshot.reviewState === "rejected"
            ? {
                action:
                  snapshot.reviewState === "approved" ? "approve" : "reject",
                source: "user",
                login: fixture.reviewer,
                comment: snapshot.comment,
                createdAt: snapshot.reviewedAt,
                carriedFrom: null,
              }
            : null,
        comments: comments[snapshot.id] ?? [],
        rejectedIn: null,
        notReviewedOnPr: false,
        history: [],
        flaky: null,
        unstable: snapshot.unstable ?? false,
      };
    },
    useAddComment:
      () =>
      async ({ snapshotId, body }) => {
        addComment(snapshotId, body.trim());
      },
    useMarkUnstable: () => async () => {},
    useApplyReview:
      () =>
      async ({ snapshotIds, action, comment }) => {
        setReviews((current) => {
          const next = { ...current };
          for (const snapshot of snapshots) {
            const state = current[snapshot.id]?.state ?? snapshot.reviewState;
            const fromBuildAction = current[snapshot.id]?.batch === true;
            const selected =
              snapshotIds !== "all"
                ? snapshotIds.includes(snapshot.id as Id<"snapshots">)
                : action === "undo"
                  ? buildAction === null || fromBuildAction
                  : state === "pending" || fromBuildAction;
            if (selected && state !== "none") {
              next[snapshot.id] = {
                state: NEXT_STATE[action],
                comment: comment || null,
                reviewedAt: Date.now(),
                batch: snapshotIds === "all" && action !== "undo",
              };
            }
          }
          return next;
        });
        if (snapshotIds === "all") {
          setBuildAction(action === "undo" ? null : action);
        }
      },
  };

  return { build, data };
}
