import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Copy,
  Download,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Volume2,
  VolumeX,
  MoreHorizontal,
  Film,
  ExternalLink,
  File,
} from "lucide-react";
import { IconButton, Tooltip, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, Toolbar, ToolbarSeparator, ToolbarText, Slider } from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { useDocumentActive } from "@/renderer/state/use-document-active";
import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";
import { BrokenPicture } from "./broken-picture";
import { WORKBENCH_TITLE_ACTION_CLS } from "../tab-chrome";
import { copyFileMediaImage } from "./file-media-actions";
import { useFileMediaViewport } from "./file-media-viewport";
import { cn } from "@/renderer/shared/ui/cn";
import { withImageDownloadFilename, type FileMediaDescriptor } from "@zeros/protocol/file-media";
import { openMediaInDefaultApp, openWorkspaceMedia, type FileMediaLease } from "@/renderer/platform/file-media";
import { isNativeRuntime } from "@/renderer/platform/runtime";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import { isAwayFromChat, useAddsToChat } from "@/renderer/features/remote-hosts/adds-to-chat";
import { useWorkspaceStore } from "@/renderer/state/store";
import { workspaceFileAccessKey } from "@/renderer/platform/workspace-file-scope";
import { deliverFilesToChat } from "@/renderer/features/agent/composer-file-attachment-delivery";

interface FileMediaPreviewProps {
  kind: "image" | "video";
  cwd?: string;
  source?: string;
  sourceIdentity?: string;
  mediaSource?: { cwd: string; bytes: number; media: FileMediaDescriptor };
  path: string;
  active: boolean;
  actionsContainer: HTMLElement | null;
  /** Reads the file again; left out when it isn't the one in the workspace. */
  reload?: () => Promise<unknown>;
}

/** Owns only this file's transient camera and media lifetime. FileViewer keys
 * it by workspace/tab/path/revision; the existing read cache owns source bytes. */
export function FileMediaPreview({
  kind,
  cwd: workspaceCwd,
  source,
  sourceIdentity,
  mediaSource,
  path,
  active,
  actionsContainer,
  reload,
}: FileMediaPreviewProps) {
  const visible = useDocumentActive(active);
  const identity = sourceIdentity ?? source ?? JSON.stringify([mediaSource?.cwd, path, mediaSource?.media.version]);
  const [stream, setStream] = useState<{ identity: string; lease: FileMediaLease } | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const cwd = mediaSource?.cwd, bytes = mediaSource?.bytes, version = mediaSource?.media.version, mimeType = mediaSource?.media.mimeType;
  useEffect(() => {
    if (!visible || !cwd || bytes === undefined || !version || !mimeType) return;
    let cancelled = false, lease: FileMediaLease | undefined;
    setStreamError(null);
    void openWorkspaceMedia({ cwd, path, bytes, media: { version, mimeType } }).then(value => {
      lease = value;
      if (cancelled) value.release();
      else setStream({ identity, lease: value });
    }, () => { if (!cancelled) setStreamError(identity); });
    return () => { cancelled = true; lease?.release(); setStream(current => current?.lease === lease ? null : current); };
  }, [visible, cwd, path, bytes, version, mimeType, identity]);
  const lease = stream?.identity === identity ? stream.lease : null;
  const inlineSource = useMemo(() => kind === "image" && source
    ? withImageDownloadFilename(source, path) : source, [kind, source, path]);
  const displayedSource = visible ? inlineSource ?? lease?.url ?? null : null;
  const [media, setMedia] = useState<
    HTMLImageElement | HTMLVideoElement | null
  >(null);
  const [loaded, setLoaded] = useState<{
    source: string;
    error: boolean;
  } | null>(null);
  if (loaded && loaded.source !== displayedSource) setLoaded(null);
  const [copying, setCopying] = useState<AbortController | null>(null);
  const pendingCopy = useRef<AbortController | null>(null);
  const ready = !!displayedSource && loaded?.source === displayedSource && !loaded.error;
  const failed = streamError === identity || (loaded?.source === displayedSource && loaded?.error);
  const camera = useFileMediaViewport(media, identity, visible, ready);
  const playback = useRef({ identity, time: 0, muted: false });
  if (playback.current.identity !== identity) playback.current = { identity, time: 0, muted: false };
  const [extracting, setExtracting] = useState(false);
  const extraction = useRef<AbortController | null>(null);
  const targetChatId = useWorkspaceStore(state => {
    if (!workspaceCwd) return null;
    const id = state.activeChatByFolder[workspaceCwd] ?? state.activeChatId;
    return state.chats.some(chat => chat.id === id && chat.folder === workspaceCwd && !chat.archived) ? id : null;
  });
  useEffect(() => {
    setExtracting(false);
    return () => { extraction.current?.abort(); extraction.current = null; };
  }, [visible, identity, workspaceCwd, targetChatId]);
  const takesFrames = useAddsToChat(targetChatId, "file", visible);
  const attachFrames = async () => {
    if (!visible || !ready || !displayedSource || !workspaceCwd || !targetChatId || extraction.current || isAwayFromChat(targetChatId)) return;
    const controller = new AbortController(); extraction.current = controller; setExtracting(true);
    const access = workspaceFileAccessKey(workspaceCwd), name = path.split("/").pop() ?? path;
    try {
      const { videoContextFiles } = await import("@/renderer/features/agent/composer-editor/video-context-files");
      const files = await videoContextFiles({ name, url: displayedSource }, controller.signal);
      if (controller.signal.aborted || workspaceFileAccessKey(workspaceCwd) !== access) return;
      const state = useWorkspaceStore.getState();
      if ((state.activeChatByFolder[workspaceCwd] ?? state.activeChatId) !== targetChatId ||
          !state.chats.some(chat => chat.id === targetChatId && chat.folder === workspaceCwd && !chat.archived)) return;
      if (!files.length) { toast.error("No frames could be extracted from this video."); return; }
      if (isAwayFromChat(targetChatId)) return;
      deliverFilesToChat(targetChatId, { id: `video-frames:${crypto.randomUUID()}`, files, groupName: `${name} frames` }, { focus: false });
      toast.success("Frames and timeline attached");
    } catch { if (!controller.signal.aborted) toast.error("Couldn't attach video frames."); }
    finally { if (extraction.current === controller) { extraction.current = null; setExtracting(false); } }
  };

  useLayoutEffect(() => {
    if (!visible && media?.tagName === "VIDEO")
      (media as HTMLVideoElement).pause();
    return () => {
      pendingCopy.current?.abort();
      pendingCopy.current = null;
      if (media?.tagName === "VIDEO") {
        const video = media as HTMLVideoElement;
        if (video.hasAttribute("src") && playback.current.identity === identity) playback.current = { identity, time: video.currentTime, muted: video.muted };
        video.pause();
        // Release buffered ranges and decoder surfaces when parked/hidden.
        video.removeAttribute("src"); video.load();
      }
    };
  }, [media, identity, visible]);

  const [opening, setOpening] = useState(false);
  const cloud = isCloudWorkspace(workspaceCwd);
  const canOpenInApp = isNativeRuntime() && !!workspaceCwd && (!cloud || !!lease);
  const openInApp = async () => {
    if (!workspaceCwd || opening) return;
    setOpening(true);
    try {
      const folder = cloud ? parseCloudWorkspaceKey(workspaceCwd) : null;
      const root = folder
        ? { kind: "cloud" as const, workspaceId: folder.workspaceId, relativePath: folder.relativePath }
        : { kind: "local" as const, folder: workspaceCwd };
      try {
        await openMediaInDefaultApp({ path, root });
        return;
      } catch (error) {
        // A cloud file opens from its synced copy on this Mac; without one,
        // the person saves a copy and that copy opens.
        if (!cloud || !lease) throw error;
      }
      const saved = await lease.download(path.split("/").pop() ?? path);
      if (saved) await openMediaInDefaultApp({ saved });
    } catch {
      toast.error("Couldn't open this file.");
    } finally {
      setOpening(false);
    }
  };
  const copy = () => {
    if (!media || !visible || !ready || !displayedSource || pendingCopy.current) return;
    const controller = new AbortController();
    pendingCopy.current = controller;
    setCopying(controller);
    void copyFileMediaImage(media, source ?? displayedSource, controller.signal)
      .then(() => {
        if (!controller.signal.aborted)
          toast.success(
            kind === "video" ? "Video frame copied" : "Image copied",
          );
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          toast.error("Couldn't copy image", {
            description:
              error instanceof Error && error.name !== "NotAllowedError"
                ? error.message
                : "Allow clipboard access or download the file instead.",
          });
      })
      .finally(() => {
        if (pendingCopy.current === controller) {
          pendingCopy.current = null;
          setCopying(null);
        }
      });
  };
  const copyLabel = kind === "video" ? "Copy current frame" : "Copy image";
  const downloadLabel = kind === "video" ? "Download video" : "Download image";
  const loadedMedia = () => {
    if (displayedSource) setLoaded({ source: displayedSource, error: false });
  };
  const failedMedia = () => {
    if (displayedSource) setLoaded({ source: displayedSource, error: true });
  };

  return (
    <div
      data-file-media-preview={kind}
      className="flex h-full min-h-0 flex-col overflow-hidden"
    >
      {actionsContainer &&
        active &&
        createPortal(
          <>
            <Tooltip label={copyLabel}>
              <IconButton
                label={copyLabel}
                size="standard"
                className={WORKBENCH_TITLE_ACTION_CLS}
                disabled={
                  !ready || (!!copying && !copying.signal.aborted) || !visible
                }
                onClick={copy}
              >
                <Copy className="size-3.5" />
              </IconButton>
            </Tooltip>
            {canOpenInApp && <Tooltip label="Open in default app">
              <IconButton
                label="Open in default app"
                size="standard"
                className={WORKBENCH_TITLE_ACTION_CLS}
                disabled={opening || !visible}
                onClick={() => void openInApp()}
              >
                <ExternalLink className="size-3.5" />
              </IconButton>
            </Tooltip>}
            {kind === "video" ? <DropdownMenu>
              <DropdownMenuTrigger asChild><IconButton label="Video actions" size="standard" className={WORKBENCH_TITLE_ACTION_CLS}><MoreHorizontal className="size-3.5" /></IconButton></DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {lease ? <DropdownMenuItem onSelect={() => { void lease.download(path.split("/").pop() ?? path).catch(() => toast.error("Couldn't download this file.")); }}><Download className="size-3.5" />Download</DropdownMenuItem>
                  : <DropdownMenuItem asChild disabled={!source}><a href={source} download={path.split("/").pop()}><Download className="size-3.5" />Download</a></DropdownMenuItem>}
                {takesFrames && <DropdownMenuItem disabled={!ready || !visible || !targetChatId || extracting} onSelect={() => void attachFrames()}><Film className="size-3.5" />{extracting ? "Extracting frames…" : "Attach as frames"}</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu> : <Tooltip label={downloadLabel}>
              {lease ? <IconButton
                label={downloadLabel}
                size="standard"
                className={WORKBENCH_TITLE_ACTION_CLS}
                onClick={() => { void lease.download(path.split("/").pop() ?? path).catch(() => toast.error("Couldn't download this file.")); }}
              ><Download className="size-3.5" /></IconButton> : <IconButton
                label={downloadLabel}
                size="standard"
                className={WORKBENCH_TITLE_ACTION_CLS}
                asChild
                disabled={!source}
              >
                <a href={source} download={path.split("/").pop()}>
                  <Download className="size-3.5" />
                </a>
              </IconButton>}
            </Tooltip>}
          </>,
          actionsContainer,
        )}
      <div
        ref={camera.viewport}
        data-testid="file-media-viewport"
        role="region"
        aria-label={`${kind === "video" ? "Video" : "Image"} preview. Drag to pan; scroll to zoom.`}
        aria-keyshortcuts="+ - 0 ArrowLeft ArrowRight ArrowUp ArrowDown"
        tabIndex={visible && ready ? 0 : -1}
        className={cn(
          "focus-visible:outline-accent relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden p-4 -outline-offset-2 focus-visible:outline-1 data-[dragging=true]:cursor-grabbing",
          ready ? "cursor-grab" : "cursor-default",
        )}
      >
        {failed && (kind === "image"
          ? <BrokenPicture key={identity} cwd={workspaceCwd} path={path} reload={reload} />
          : <EmptyState icon={File}>This video can't be previewed. Download it to open it.</EmptyState>)}
        {displayedSource &&
          (kind === "image" ? (
            <img
              ref={setMedia}
              src={displayedSource}
              crossOrigin="anonymous"
              alt={path}
              draggable={false}
              onLoad={loadedMedia}
              onError={failedMedia}
              className="max-h-full max-w-full shrink-0 object-contain select-none"
              hidden={!!failed}
            />
          ) : (
            <video
              key={identity}
              ref={setMedia}
              src={displayedSource}
              crossOrigin="anonymous"
              aria-label={path}
              playsInline
              preload="metadata"
              draggable={false}
              onLoadedData={loadedMedia}
              onLoadedMetadata={event => {
                const saved = playback.current, video = event.currentTarget;
                if (saved.identity === identity) {
                  video.muted = saved.muted;
                  if (saved.time > 0) video.currentTime = Math.min(saved.time, Number.isFinite(video.duration) ? video.duration : saved.time);
                }
              }}
              onError={failedMedia}
              className="max-h-full max-w-full shrink-0 object-contain select-none"
              hidden={!!failed}
            />
          ))}
      </div>
      {/* One centred floating island: playback, a divider, then zoom. A
          video's island narrows with the tab up to 480px; an image's fits
          its four tools. */}
      <div className="relative z-1 flex shrink-0 justify-center px-3 pb-3">
        <Toolbar
          aria-label="Media controls"
          className={cn(
            "max-w-full",
            kind === "video" && media && "@container w-full max-w-120",
          )}
        >
          {kind === "video" && media && (
            <>
              <FileVideoControls
                video={media as HTMLVideoElement}
                active={visible}
                ready={ready}
                source={identity}
              />
              <ToolbarSeparator />
            </>
          )}
          <div
            role="group"
            aria-label="Preview zoom"
            className="flex shrink-0 items-center gap-0.5"
          >
            <Tooltip label="Zoom out">
              <IconButton
                ref={camera.zoomOut}
                label="Zoom out"
                disabled={!ready || !visible}
                onClick={() => camera.actions.current.zoomOut()}
              >
                <Minus />
              </IconButton>
            </Tooltip>
            <output
              ref={camera.percentage}
              aria-label="Zoom percentage"
              aria-live="off"
              className="w-10 text-center text-xs leading-4.5 tabular-nums"
            >
              100%
            </output>
            <Tooltip label="Zoom in">
              <IconButton
                ref={camera.zoomIn}
                label="Zoom in"
                disabled={!ready || !visible}
                onClick={() => camera.actions.current.zoomIn()}
              >
                <Plus />
              </IconButton>
            </Tooltip>
            <Tooltip label="Reset zoom and position (100%)">
              <IconButton
                label="Reset zoom and position"
                disabled={!ready || !visible}
                onClick={() => camera.actions.current.reset()}
              >
                <RotateCcw />
              </IconButton>
            </Tooltip>
          </div>
        </Toolbar>
      </div>
    </div>
  );
}

function videoTime(seconds: number) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

/** Native events drive this small control strip only while visible. There is
 * no time polling, and playback never reconciles the preview or its camera. */
function FileVideoControls({
  video,
  active,
  ready,
  source,
}: {
  video: HTMLVideoElement;
  active: boolean;
  ready: boolean;
  source: string;
}) {
  const [state, setState] = useState({
    playing: false,
    time: 0,
    duration: 0,
    muted: false,
  });
  const generation = useRef(0);
  useLayoutEffect(() => {
    generation.current += 1;
    return () => {
      generation.current += 1;
    };
  }, [video, active, source]);
  useEffect(() => {
    if (!active) return;
    const update = () =>
      setState({
        playing: !video.paused && !video.ended,
        time: video.currentTime,
        duration: video.duration,
        muted: video.muted,
      });
    update();
    const events = [
      "play",
      "pause",
      "ended",
      "timeupdate",
      "durationchange",
      "loadedmetadata",
      "volumechange",
    ];
    for (const event of events) video.addEventListener(event, update);
    return () => {
      for (const event of events) video.removeEventListener(event, update);
    };
  }, [video, active, source]);
  const playingLabel = state.playing ? "Pause video" : "Play video";
  const duration = Number.isFinite(state.duration) ? state.duration : 0;
  return (
    <div
      role="group"
      aria-label="Video playback"
      className="flex min-w-0 flex-1 items-center gap-0.5"
    >
      <Tooltip label={playingLabel}>
        <IconButton
          label={playingLabel}
          disabled={!ready || !active}
          onClick={() => {
            if (!video.paused) video.pause();
            else {
              const started = generation.current;
              void video.play().catch(() => {
                if (active && generation.current === started)
                  toast.error("This video couldn't be played.");
              });
            }
          }}
        >
          {state.playing ? <Pause /> : <Play />}
        </IconButton>
      </Tooltip>
      <Slider
        min={0}
        max={duration || 1}
        step={0.1}
        value={[Math.min(state.time, duration)]}
        disabled={!active || !ready || !duration}
        label="Seek video"
        valueText={`${videoTime(state.time)} of ${videoTime(duration)}`}
        className="mx-1.5 min-w-12 flex-1"
        onValueChange={([time = 0]) => {
          video.currentTime = time;
          // A controlled slider must publish its value synchronously. Waiting
          // for timeupdate lets React restore the old value mid-drag.
          setState((current) => ({ ...current, time }));
        }}
      />
      {/* The seek bar takes the slack down to 48px; the time gives way first. */}
      <ToolbarText className="shrink-0 tabular-nums @max-[400px]:hidden">
        {videoTime(state.time)} / {videoTime(duration)}
      </ToolbarText>
      <Tooltip label={state.muted ? "Unmute video" : "Mute video"}>
        <IconButton
          label={state.muted ? "Unmute video" : "Mute video"}
          disabled={!ready || !active}
          onClick={() => {
            video.muted = !video.muted;
          }}
        >
          {state.muted ? <VolumeX /> : <Volume2 />}
        </IconButton>
      </Tooltip>
    </div>
  );
}
