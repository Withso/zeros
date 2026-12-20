// ──────────────────────────────────────────────────────────
// Publish to GitHub dialog
// ──────────────────────────────────────────────────────────
//
// The "Publish to GitHub" offer for a LOCAL project: create a private GitHub
// repo, add it as `origin`, and push. Handles both states the engine supports —
// a non-git folder (git-init first) and a git-but-remoteless folder. Driven by
// AddProjectProvider's `publishToGithub(repoRoot, name)` action; surfaced from
// the per-project "Publish" affordance and (optionally) Quick Start.
//
// Owner dropdown = the authed user + their orgs; the repo-name field live-checks
// availability. Private is on by default. Desktop-only (the engine refuses these
// ops for a relay client).

import { useEffect, useRef, useState } from "react";

import { Button, GithubIcon, Input } from "../../shared/ui";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../shared/ui/primitives/select";
import { Switch } from "../../shared/ui/primitives/switch";
import { toast } from "../../shared/ui/primitives/elements";

import {
  ghCheckRepoName,
  ghListOwners,
  ghPublishRepo,
  isGitErrorShape,
  type GithubOwner,
} from "../../platform/git";
import { notifyProjectsChanged } from "../../state/use-projects";
import { upsertProject } from "../../state/projects-store";
import {
  ghOwnersCache,
  GITHUB_READ_MAX_AGE_MS,
} from "../../state/read-caches";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { useBridgeStatus } from "../../platform/bridge/use-bridge";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";

const NO_OWNERS: GithubOwner[] = [];

interface PublishToGithubDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The local project root to publish. */
  repoRoot: string | null;
  /** Prefill for the repo name (the project's leaf name). */
  defaultName?: string;
  onPublished?: (args: { repoRoot: string; originUrl: string }) => void;
}

type NameState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available" }
  | { kind: "taken" }
  | { kind: "error"; message: string };

/** Sanitize a folder leaf into a plausible repo name (GitHub allows alnum, `-`,
 *  `_`, `.`). Spaces → hyphens; strip the rest. */
function toRepoName(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .replace(/^[-.]+/, "");
}

export function PublishToGithubDialog({
  open,
  onOpenChange,
  repoRoot,
  defaultName,
  onPublished,
}: PublishToGithubDialogProps) {
  const [owner, setOwner] = useState<string>("");
  const [name, setName] = useState("");
  const [isPrivate, setIsPrivate] = useState(true);
  const [nameState, setNameState] = useState<NameState>({ kind: "idle" });
  const [busy, setBusy] = useState(false);

  // Owners (authed user + orgs) change rarely: cached, so reopening the
  // dialog shows the account list instantly and refetches only when stale.
  const connected = useBridgeStatus() === "connected";
  const ownersRead = useRecoveringRead(
    ghOwnersCache,
    open ? "owners" : null,
    () => ghListOwners(),
    { maxAgeMs: GITHUB_READ_MAX_AGE_MS, connected },
  );
  const owners = ownersRead.data ?? NO_OWNERS;
  const ownersError =
    ownersRead.data === undefined && ownersRead.error
      ? ownersRead.error.message
      : null;
  const signedOut =
    ownersError !== null &&
    isGitErrorShape(ownersRead.error) &&
    ownersRead.error.code === "NOT_AUTHENTICATED";
  const openGithubSettings = useOpenGithubSettings();

  // Reset the form on open.
  useEffect(() => {
    if (!open) return;
    setName(toRepoName(defaultName ?? ""));
    setIsPrivate(true);
    setNameState({ kind: "idle" });
    setBusy(false);
  }, [open, defaultName]);

  // Default the owner to the first account once the list is available.
  useEffect(() => {
    if (!open || owner) return;
    if (owners.length > 0) setOwner(owners[0].login);
  }, [open, owner, owners]);

  // Debounced repo-name availability check.
  const checkSeq = useRef(0);
  useEffect(() => {
    if (!open) return;
    const trimmed = name.trim();
    if (!trimmed || !owner) {
      setNameState({ kind: "idle" });
      return;
    }
    setNameState({ kind: "checking" });
    const seq = ++checkSeq.current;
    const id = window.setTimeout(() => {
      void ghCheckRepoName({ owner, name: trimmed })
        .then((r) => {
          if (seq !== checkSeq.current) return;
          setNameState({ kind: r.available ? "available" : "taken" });
        })
        .catch((err: unknown) => {
          if (seq !== checkSeq.current) return;
          setNameState({
            kind: "error",
            message: err instanceof Error ? err.message : "Check failed",
          });
        });
    }, 400);
    return () => window.clearTimeout(id);
  }, [name, owner, open]);

  const canSubmit =
    !!repoRoot &&
    !!owner &&
    name.trim().length > 0 &&
    nameState.kind !== "taken" &&
    nameState.kind !== "checking" &&
    !busy;

  const handlePublish = async () => {
    if (!canSubmit || !repoRoot) return;
    setBusy(true);
    try {
      const res = await ghPublishRepo({
        repoRoot,
        name: name.trim(),
        owner,
        private: isPrivate,
      });
      // Stamp the new remote onto the project so git surfaces light up.
      upsertProject({ repoRoot, originUrl: res.originUrl, isGitRepository: true });
      notifyProjectsChanged();
      toast.success(`Published to ${res.owner}/${res.repo}`);
      onPublished?.({ repoRoot, originUrl: res.originUrl });
      onOpenChange(false);
    } catch (err: unknown) {
      if (isGitErrorShape(err)) {
        toast.error(`Couldn't publish: ${err.message}`, {
          description: err.remediation ?? undefined,
        });
      } else {
        toast.error(
          `Couldn't publish: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-[520px]"
        onSubmitShortcut={() => void handlePublish()}
        submitDisabled={!canSubmit}
      >
        <DialogHeader>
          <DialogTitle className="font-medium">
            Create a private GitHub repo?
          </DialogTitle>
          <DialogDescription className="text-fg2 text-xs">
            Zeros will create a private GitHub repo, add it as{" "}
            <code className="bg-bg2-hover text-fg1 rounded-sm px-1 text-xs">
              origin
            </code>
            , and push the current branch. Git is initialized first if needed.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-5">
          {signedOut ? (
            <div className="flex items-center gap-2 text-sm text-fg2">
              <p>Sign in to GitHub to publish.</p>
              <Button
                variant="secondary"
                onClick={() => {
                  onOpenChange(false);
                  openGithubSettings();
                }}
              >
                Sign in
              </Button>
            </div>
          ) : ownersError ? (
            <div className="flex items-center gap-2 text-sm text-fg2">
              <p>Couldn't load GitHub accounts.</p>
              <Button variant="secondary" onClick={ownersRead.refresh}>Retry</Button>
            </div>
          ) : (
            <>
              {/* Owner */}
              <div className="flex flex-col gap-1.5">
                <label className="text-fg1 text-sm font-medium">Owner</label>
                <Select value={owner} onValueChange={setOwner}>
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Select an owner" />
                  </SelectTrigger>
                  <SelectContent>
                    {owners.map((o) => (
                      <SelectItem key={o.login} value={o.login}>
                        {o.login}
                        {o.type === "org" ? " (org)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Repository name */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="pub-name"
                  className="text-fg1 text-sm font-medium"
                >
                  Repository name
                </label>
                <Input
                  id="pub-name"
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="my-project"
                  spellCheck={false}
                />
                {owner && name.trim() && (
                  <p className="text-fg2 text-xs">
                    Will create{" "}
                    <span className="bg-bg2-hover text-fg1 rounded-sm px-1 text-xs">
                      {owner}/{name.trim()}
                    </span>
                  </p>
                )}
                {nameState.kind === "available" && (
                  <p className="text-fg2 text-xs">
                    Repository name is available.
                  </p>
                )}
                {nameState.kind === "taken" && (
                  <p className="text-red-text text-xs">
                    That repository already exists.
                  </p>
                )}
                {nameState.kind === "error" && (
                  <p className="text-red-text text-xs">{nameState.message}</p>
                )}
              </div>

              {/* Private toggle */}
              <label className="flex items-center justify-between gap-2">
                <span className="flex flex-col gap-0.5">
                  <span className="text-fg1 text-sm font-medium">
                    Private repository
                  </span>
                  <span className="text-fg2 text-xs">
                    Only you (and collaborators you add) can see it.
                  </span>
                </span>
                <Switch checked={isPrivate} onCheckedChange={setIsPrivate} />
              </label>
            </>
          )}

          {/* Footer */}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handlePublish}
            disabled={!canSubmit}
          >
            {busy ? (
              <ZerosSpinner size={16} tone="inverted" />
            ) : (
              <GithubIcon className="size-3.5" />
            )}
            <span>Create repo and publish</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
