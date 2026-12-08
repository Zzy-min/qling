import { useCallback, useEffect, useState } from "react";
import type { DesktopWorktreeItem } from "@protocol";
import type { DesktopBridgeClient } from "../lib/desktop-client";

export function useWorktreeManager(client: DesktopBridgeClient, workspaceDir?: string) {
  const [worktrees, setWorktrees] = useState<DesktopWorktreeItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshWorktrees = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await client.rpc<{ worktrees: DesktopWorktreeItem[] }>("worktree.list");
      setWorktrees(Array.isArray(res?.worktrees) ? res.worktrees : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  const createWorktree = useCallback(
    async (name: string, baseBranch?: string) => {
      setError(null);
      const created = await client.rpc<DesktopWorktreeItem>("worktree.create", {
        name,
        ...(baseBranch ? { baseBranch } : {}),
      });
      await refreshWorktrees();
      return created;
    },
    [client, refreshWorktrees],
  );

  const removeWorktree = useCallback(
    async (worktreePath: string, force = false) => {
      setError(null);
      await client.rpc("worktree.remove", { path: worktreePath, force });
      await refreshWorktrees();
    },
    [client, refreshWorktrees],
  );

  useEffect(() => {
    void refreshWorktrees();
  }, [refreshWorktrees, workspaceDir]);

  return {
    worktrees,
    loading,
    error,
    refreshWorktrees,
    createWorktree,
    removeWorktree,
  };
}
