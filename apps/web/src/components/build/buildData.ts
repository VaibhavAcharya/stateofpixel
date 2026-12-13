import { conclude } from "@stateofpixel/backend/conclude";
import type { Id } from "@stateofpixel/backend/dataModel";
import { useNavigate, useParams } from "@tanstack/react-router";
import { createContext, useCallback, useContext } from "react";
import {
  api,
  POLL_MS,
  useMutation,
  usePaginatedQuery,
  usePolledQuery,
} from "../../lib/backend";
import type { DiffStatus, ReviewState } from "../ui";
import type { Build, Snapshot, SnapshotRow } from "./types";

export type ReviewAction = "approve" | "reject" | "undo";

export type SnapshotList = {
  results: SnapshotRow[];
  status: "LoadingFirstPage" | "CanLoadMore" | "LoadingMore" | "Exhausted";
  loadMore: (numItems: number) => void;
};

export type SnapshotArgs = {
  owner: string;
  name: string;
  number: number;
  snapshotId: Id<"snapshots">;
};

export type ReviewArgs = {
  buildId: Id<"builds">;
  snapshotIds: Id<"snapshots">[] | "all";
  action: ReviewAction;
  comment?: string;
};

export type SnapshotFilter = { search: string; browser: string | undefined };

export type BuildLinkParams = { owner: string; repo: string; number: string };

export type Selection = {
  snapshotId: string | undefined;
  select: (snapshotId: string, options?: { replace?: boolean }) => void;
};

export type BuildData = {
  useSnapshotGroups: (
    buildId: Id<"builds">,
    counts: Build["counts"],
    unchangedOpen: boolean,
    filter: SnapshotFilter,
  ) => Record<DiffStatus, SnapshotList>;
  useSnapshot: (args: SnapshotArgs) => Snapshot | null | undefined;
  useApplyReview: () => (args: ReviewArgs) => Promise<unknown>;
  useAddComment: () => (args: {
    snapshotId: Id<"snapshots">;
    body: string;
  }) => Promise<unknown>;
  useMarkUnstable: () => (args: {
    buildId: Id<"builds">;
    name: string;
  }) => Promise<unknown>;
  useSelection: (params: BuildLinkParams) => Selection;
};

export const NEXT_STATE: Record<ReviewAction, Exclude<ReviewState, "none">> = {
  approve: "approved",
  reject: "rejected",
  undo: "pending",
};

const SETTLED_POLL_MS = 60_000;

export function buildPollMs(build: Build | null | undefined): number {
  const settled =
    build != null &&
    (build.superseded ||
      build.status === "expired" ||
      build.status === "error" ||
      (build.status === "finalized" && build.conclusion !== "changes"));
  return settled ? SETTLED_POLL_MS : POLL_MS;
}

export const BuildPollContext = createContext(POLL_MS);

function useSnapshotGroups(
  buildId: Id<"builds">,
  counts: Build["counts"],
  unchangedOpen: boolean,
  { search, browser }: SnapshotFilter,
): Record<DiffStatus, SnapshotList> {
  const options = {
    initialNumItems: 200,
    keepPrevious: true,
    interval: useContext(BuildPollContext),
  };
  const args = (diffStatus: DiffStatus, enabled: boolean) =>
    enabled ? { buildId, diffStatus, search, browser } : ("skip" as const);
  return {
    changed: usePaginatedQuery(
      api.snapshots.list,
      args("changed", counts.changed > 0),
      options,
    ),
    added: usePaginatedQuery(
      api.snapshots.list,
      args("added", counts.added > 0),
      options,
    ),
    removed: usePaginatedQuery(
      api.snapshots.list,
      args("removed", counts.removed > 0),
      options,
    ),
    failed: usePaginatedQuery(
      api.snapshots.list,
      args("failed", counts.failed > 0),
      options,
    ),
    unchanged: usePaginatedQuery(
      api.snapshots.list,
      args("unchanged", unchangedOpen && counts.unchanged > 0),
      options,
    ),
  };
}

function useSnapshot(args: SnapshotArgs) {
  return usePolledQuery(api.snapshots.get, useContext(BuildPollContext), args);
}

function useApplyReview() {
  return useMutation(api.reviews.apply).withOptimisticUpdate((store, args) => {
    const next = NEXT_STATE[args.action];
    const ids =
      args.snapshotIds === "all" ? null : new Set<string>(args.snapshotIds);
    const buildAction = store
      .getAllQueries(api.builds.get)
      .find(({ value }) => value?.buildId === args.buildId)?.value?.buildAction;
    const known = ids !== null || buildAction === null;
    const previous = new Map<string, Exclude<ReviewState, "none">>();
    const review = <Row extends { id: string; reviewState: ReviewState }>(
      row: Row,
    ): Row => {
      const current = row.reviewState;
      const selected =
        ids !== null
          ? ids.has(row.id)
          : known &&
            (args.action === "undo"
              ? current !== "pending"
              : current === "pending");
      if (current === "none" || current === next || !selected) {
        return row;
      }
      previous.set(row.id, current);
      return { ...row, reviewState: next };
    };

    for (const { args: queryArgs, value } of store.getAllQueries(
      api.snapshots.list,
    )) {
      if (value !== undefined && queryArgs.buildId === args.buildId) {
        store.setQuery(api.snapshots.list, queryArgs, {
          ...value,
          page: value.page.map(review),
        });
      }
    }
    for (const { args: queryArgs, value } of store.getAllQueries(
      api.snapshots.get,
    )) {
      if (value?.buildId === args.buildId) {
        store.setQuery(api.snapshots.get, queryArgs, review(value));
      }
    }

    const reviewCounts = (counts: Build["counts"]) => {
      const result = { ...counts };
      if (!known) {
        return result;
      }
      if (ids !== null) {
        for (const state of previous.values()) {
          result[state]--;
          result[next]++;
        }
      } else if (args.action === "undo") {
        result.pending += result.approved + result.rejected;
        result.approved = 0;
        result.rejected = 0;
      } else {
        result[next] += result.pending;
        result.pending = 0;
      }
      return result;
    };
    const updated = new Map<string, number>();
    for (const { args: queryArgs, value } of store.getAllQueries(
      api.builds.get,
    )) {
      if (value?.buildId === args.buildId) {
        const counts = reviewCounts(value.counts);
        store.setQuery(api.builds.get, queryArgs, {
          ...value,
          counts,
          conclusion: conclude(counts),
          buildAction:
            ids !== null
              ? value.buildAction
              : args.action === "undo"
                ? null
                : args.action,
        });
        updated.set(`${queryArgs.owner}/${queryArgs.name}`, value.number);
      }
    }
    for (const { args: queryArgs, value } of store.getAllQueries(
      api.builds.list,
    )) {
      const number = updated.get(`${queryArgs.owner}/${queryArgs.name}`);
      if (value !== undefined && number !== undefined) {
        store.setQuery(api.builds.list, queryArgs, {
          ...value,
          page: value.page.map((row) => {
            if (row.number !== number) {
              return row;
            }
            const counts = reviewCounts(row.counts);
            return { ...row, counts, conclusion: conclude(counts) };
          }),
        });
      }
    }
  });
}

function useAddComment() {
  return useMutation(api.comments.add);
}

function useMarkUnstable() {
  return useMutation(api.projects.markUnstable);
}

function useSelection(params: BuildLinkParams): Selection {
  const { snapshotId } = useParams({ strict: false });
  const navigate = useNavigate();
  const { owner, repo, number } = params;
  const select = useCallback<Selection["select"]>(
    (id, options) =>
      void navigate({
        to: "/$owner/$repo/builds/$number/snapshots/$snapshotId",
        params: { owner, repo, number, snapshotId: id },
        replace: options?.replace,
      }),
    [navigate, owner, repo, number],
  );
  return { snapshotId, select };
}

export const BUILD_DATA: BuildData = {
  useSnapshotGroups,
  useSnapshot,
  useApplyReview,
  useAddComment,
  useMarkUnstable,
  useSelection,
};

export const BuildDataContext = createContext<BuildData>(BUILD_DATA);

export function useBuildData(): BuildData {
  return useContext(BuildDataContext);
}
