import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Laptop } from "lucide-react";
import { Button, Input, Textarea } from "../../shared/ui";
import { Checkbox } from "../../shared/ui/primitives/checkbox";
import { isNativeRuntime } from "../../platform/runtime";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../shared/ui/primitives/tabs";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { UserEnvironmentPanel } from "../repositories/repositories-panel";
import { useActiveOrganization, useTeams, getOrganizationStoreGeneration } from "../team/team-store";
import { usableCloudOrganization } from "../team/cloud-owner";
import { desktopOrganizationChoices } from "../team/personal-organization";
import { isFeatureEnabled } from "../../config/release-channel";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { CloudRepositoryPicker, type CloudRepositorySelection } from "./cloud-repository-picker";
import { PlaceLabel, SettingsActions, SettingsField, SettingsGroup, SettingsRow, SettingsSection } from "./settings-ui";
import { cloudEnvironmentCache, cloudEnvironmentError, cloudEnvironmentKey, readCloudEnvironment,
  copyLocalVariables, listLocalVariables, saveCloudEnvironment, saveCloudEnvironmentFile } from "./cloud-environment-api";
import { LOCAL_VARIABLE_NOTES, localVariableChoices, parseEnvironmentLines, type LocalVariableChoice } from "./cloud-environment-bulk";
import { readEnvironmentSelection, saveEnvironmentSelection } from "./environment-selection";
import { subscribeUserSettingsSection } from "./settings-navigation";
import { editMultilineValue, secretOffset, textareaValue } from "./environment-secret-value";
import "./environment-panel.css";

const defaultEnvironmentPath = ".env.local";

/** `unified` shows this Mac and the cloud as two groups on one page instead of two tabs. */
export function EnvironmentPanel({ surfaceActive = true, unified = false }: { surfaceActive?: boolean; unified?: boolean }) {
  // The active organization's cloud, while usable.
  const organization = usableCloudOrganization(useActiveOrganization()), { me } = useTeams();
  const member = me ? desktopOrganizationChoices(me).find(row => row.id === organization?.id) : undefined;
  if (!isFeatureEnabled("cloud-workspaces") || !organization || !me || !member?.workspaceCapabilities.cloud)
    return unified ? <SettingsSection title={<PlaceLabel place="mac" />}><UserEnvironmentPanel /></SettingsSection> : <UserEnvironmentPanel />;
  return surfaceActive ? <EnvironmentScope key={`${me.user.id}:${getOrganizationStoreGeneration()}:${organization.id}`}
    userId={me.user.id} organizationId={organization.id} active={surfaceActive} unified={unified} /> : null;
}

function EnvironmentScope({ userId, organizationId, active, unified }: { userId: string; organizationId: string; active: boolean; unified: boolean }) {
  const [selection, setSelection] = useState(() => readEnvironmentSelection(userId, organizationId));
  const lifetime = useRef(new AbortController());
  useLayoutEffect(() => {
    if (lifetime.current.signal.aborted) { lifetime.current = new AbortController(); setSelection(current => ({ ...current })); }
    return () => lifetime.current.abort();
  }, []);
  useLayoutEffect(() => subscribeUserSettingsSection(section => {
    if (section !== "environment") return;
    lifetime.current.abort();
    lifetime.current = new AbortController();
    setSelection(readEnvironmentSelection(userId, organizationId));
  }), [userId, organizationId]);
  // The unified page has no tabs; keep the saved tab so the tabbed page reopens where it was.
  const select = (scope: "local" | "cloud", repository = selection.repository) => {
    lifetime.current.abort(); lifetime.current = new AbortController();
    const next = { scope: unified ? selection.scope : scope, repository }; saveEnvironmentSelection(userId, organizationId, next); setSelection(next);
  };
  const cloudShown = active && (unified || selection.scope === "cloud");
  const cloud = <div className="flex flex-col gap-6">
    <SettingsSection title={unified ? <PlaceLabel place="cloud" /> : "Cloud environment"} description="Private defaults for your cloud workspaces. Changes apply right away; restart open terminals and servers to use them.">
      <CloudRepositoryPicker userId={userId} organizationId={organizationId} active={cloudShown} requiresRepositoryConfiguration
        value={selection.repository ? [selection.repository] : []} onChange={rows => select("cloud", rows[0] ?? null)} />
    </SettingsSection>
    {cloudShown && selection.repository && <CloudEnvironmentEditor
      key={`${selection.repository.id}:${selection.repository.owner}/${selection.repository.name}`}
      organizationId={organizationId} repository={selection.repository} signal={lifetime.current.signal} />}
  </div>;
  if (unified) return <div className="flex flex-col gap-8">
    <SettingsSection title={<PlaceLabel place="mac" />}><UserEnvironmentPanel /></SettingsSection>
    {cloud}
  </div>;
  return <Tabs value={selection.scope} onValueChange={value => select(value === "cloud" ? "cloud" : "local")}>
    <TabsList aria-label="Environment location"><TabsTrigger value="local">Local</TabsTrigger><TabsTrigger value="cloud">Cloud</TabsTrigger></TabsList>
    {/* The old rail showed this organization's values read-only here; stable keeps that. */}
    <TabsContent value="local"><UserEnvironmentPanel ownerOrganizationId={organizationId} /></TabsContent>
    <TabsContent value="cloud" className="mt-6">{cloud}</TabsContent>
  </Tabs>;
}

export function CloudEnvironmentEditor({ organizationId, repository, signal }: {
  organizationId: string; repository: CloudRepositorySelection; signal: AbortSignal;
}) {
  const key = cloudEnvironmentKey(organizationId, repository);
  const snapshot = useRecoveringRead(cloudEnvironmentCache, key, readCloudEnvironment, { maxAgeMs: 30_000 });
  const [name, setName] = useState(""), [value, setValue] = useState(""), [path, setPath] = useState(defaultEnvironmentPath);
  const [savedLines, setSavedLines] = useState(0), [added, setAdded] = useState(0);
  const [copying, setCopying] = useState(false), [choices, setChoices] = useState<LocalVariableChoice[] | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set()), [listError, setListError] = useState<string | null>(null);
  const [file, setFile] = useState<File | string | null>(null), [fileGeneration, setFileGeneration] = useState(0);
  const [replacement, setReplacement] = useState<{ path: string; revision: number } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null), [clearing, setClearing] = useState(false);
  const lifetime = useRef(new AbortController());
  const valueInput = useRef<HTMLTextAreaElement>(null), pathInput = useRef<HTMLInputElement>(null), running = useRef(false);
  useLayoutEffect(() => {
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController();
    return () => lifetime.current.abort();
  }, []);
  const current = () => !signal.aborted && !lifetime.current.signal.aborted;
  const run = async (action: (signal: AbortSignal) => Promise<unknown>, done?: () => void) => {
    if (!current() || running.current || !snapshot.data || snapshot.readError) return;
    running.current = true; setBusy(true); setError(null);
    try {
      await action(AbortSignal.any([signal, lifetime.current.signal]));
      if (current()) done?.();
    } catch (cause) {
      if (current()) { setError(cloudEnvironmentError(cause)); snapshot.refresh(); }
    } finally { running.current = false; if (current()) setBusy(false); }
  };
  const revision = snapshot.data?.revision ?? 0, disabled = busy || !snapshot.data || !!snapshot.readError;
  const replace = (next: string) => { setName(next); setValue(""); setSavedLines(0); setAdded(0); valueInput.current?.focus(); };
  const shownValue = textareaValue(value);
  const lines = shownValue.split("\n").length;
  const pastedVariables = useMemo(() => lines > 1 ? parseEnvironmentLines(value) : null, [lines, value]);
  const pastedCount = pastedVariables ? Object.keys(pastedVariables).length : 0;
  const openCopy = () => {
    const cloudNames = new Set(snapshot.data?.variables.map(variable => variable.name));
    setCopying(true); setChoices(null); setListError(null); setError(null);
    void listLocalVariables().then(local => {
      if (!current()) return;
      const next = localVariableChoices(local, cloudNames);
      setChoices(next);
      setTicked(new Set(next.filter(choice => choice.checked).map(choice => choice.name)));
    }, (cause: unknown) => { if (current()) setListError(cloudEnvironmentError(cause)); });
  };
  const pastedFile = typeof file === "string";
  const fileConflict = snapshot.data?.files.some(saved => saved.path === path);
  const saveFile = (destination: string, expectedRevision: number) => {
    if (file === null) return;
    const selected = typeof file === "string" ? { size: new TextEncoder().encode(file).byteLength, text: async () => file } : file;
    void run(s => saveCloudEnvironmentFile(key, expectedRevision, destination, selected, s), () => {
      if (pastedFile) setValue(currentValue => currentValue === file ? "" : currentValue);
      setFile(null);
      setFileGeneration(g => g + 1);
    });
  };
  return <div className="flex flex-col gap-6">
    <p className="text-fg2 text-xs">Values are write-only. Agents, setup and terminals in your workspace can read them. They are never copied to the shared Cloud Computer.</p>
    {snapshot.loading && <p className="text-fg2 text-xs" role="status">Loading environment…</p>}
    {(error || snapshot.error) && <p className="text-red-text text-xs" role="alert">{error ?? cloudEnvironmentError(snapshot.error)}</p>}
    <SettingsGroup title="Application variables" description="Up to 128 variables, 16 KiB per value. Runtime and provider names are reserved."
      action={isNativeRuntime() && <Button variant="ghost" size="compact" disabled={disabled} onClick={openCopy}><Laptop aria-hidden />Copy from this Mac</Button>}>
      {snapshot.data?.variables.map(variable => <SettingsRow key={variable.name} label={variable.name} hint={`${variable.bytes} bytes · Value saved`}>
        <div className="flex gap-2"><Button variant="ghost" disabled={disabled} onClick={() => replace(variable.name)} aria-label={`Replace ${variable.name}`}>Replace</Button>
          <Button variant="ghost" disabled={disabled} onClick={() => void run(s => saveCloudEnvironment(key, { expectedRevision: revision, variables: { [variable.name]: null } }, s))} aria-label={`Remove ${variable.name}`}>Remove</Button></div>
      </SettingsRow>)}
      <SettingsField label="Variable name" htmlFor="cloud-environment-name"><Input id="cloud-environment-name" placeholder="APP_API_KEY" value={name} disabled={busy} autoComplete="off" spellCheck={false} maxLength={128} onChange={event => setName(event.target.value)} /></SettingsField>
      <SettingsField label="New value" htmlFor="cloud-environment-value"
        hint={<span id="cloud-environment-value-hint" className={savedLines > 1 || added ? "text-green-text" : undefined} aria-live="polite">
          {added ? `${added} ${added === 1 ? "variable" : "variables"} added` : savedLines > 1 ? `${savedLines} lines saved · stays hidden`
            : lines > 1 ? `${lines} lines · stays hidden after saving` : "Saving the same name replaces its value."}
        </span>}>
        <Textarea id="cloud-environment-value" className="cloud-environment-secret" ref={valueInput}
          aria-describedby="cloud-environment-value-hint" autoComplete="new-password" autoCapitalize="off" autoCorrect="off"
          spellCheck={false} value={shownValue} disabled={busy}
          onCopy={event => event.preventDefault()} onCut={event => event.preventDefault()}
          onDragStart={event => event.preventDefault()}
          onChange={event => {
            const input = event.currentTarget;
            setValue(editMultilineValue(value, input.value, input.selectionStart));
            setSavedLines(0); setAdded(0);
          }}
          onPaste={event => {
            const pasted = event.clipboardData.getData("text/plain");
            if (!pasted.includes("\r")) return;
            event.preventDefault();
            const input = event.currentTarget;
            const from = secretOffset(value, input.selectionStart), to = secretOffset(value, input.selectionEnd);
            input.setRangeText(textareaValue(pasted), input.selectionStart, input.selectionEnd, "end");
            setValue(value.slice(0, from) + pasted + value.slice(to));
            setSavedLines(0); setAdded(0);
          }} />
      </SettingsField>
      <SettingsActions>
        {lines > 1 && <Button variant="ghost" disabled={disabled} onClick={() => {
          if (!path) setPath(defaultEnvironmentPath);
          setFile(value);
          setFileGeneration(g => g + 1);
          pathInput.current?.focus();
        }}>Save as env file</Button>}
        {pastedVariables && <Button disabled={disabled} onClick={() => void run(s => saveCloudEnvironment(key, { expectedRevision: revision, variables: pastedVariables }, s), () => {
          setValue(""); setSavedLines(0); setAdded(pastedCount);
        })}>Add {pastedCount} variables</Button>}
        <Button disabled={disabled || !name} onClick={() => void run(s => saveCloudEnvironment(key, { expectedRevision: revision, variables: { [name]: value } }, s), () => {
          setName(""); setValue(""); setSavedLines(lines); setAdded(0);
        })}>Save variable</Button>
      </SettingsActions>
    </SettingsGroup>
    <SettingsGroup title="Environment files" description="Choose up to 16 .env files, 64 KiB each. The destination must be untracked and ignored by Git; existing files are never replaced during initial setup.">
      {snapshot.data?.files.map(saved => <SettingsRow key={saved.path} label={saved.path} hint={`${saved.bytes} bytes · Contents saved`}>
        <div className="flex gap-2"><Button variant="ghost" disabled={disabled} onClick={() => { setPath(saved.path); setFile(null); setFileGeneration(g => g + 1); }} aria-label={`Replace ${saved.path}`}>Replace</Button>
          <Button variant="ghost" disabled={disabled} onClick={() => void run(s => saveCloudEnvironment(key, { expectedRevision: revision, files: [{ path: saved.path, content: null }] }, s))} aria-label={`Remove ${saved.path}`}>Remove</Button></div>
      </SettingsRow>)}
      <SettingsField label="Destination path" htmlFor="cloud-environment-path" hint={fileConflict ? "A saved environment file already uses this path." : undefined}><Input id="cloud-environment-path" ref={pathInput} placeholder="config/.env.local" autoComplete="off" spellCheck={false} value={path} disabled={busy} onChange={event => setPath(event.target.value)} /></SettingsField>
      <SettingsField label="Choose file" htmlFor="cloud-environment-file" hint={pastedFile ? "Pasted contents ready to save." : undefined}><Input key={fileGeneration} id="cloud-environment-file" type="file" disabled={busy} onChange={event => setFile(event.target.files?.[0] ?? null)} /></SettingsField>
      <SettingsActions><Button disabled={disabled || file === null || !path} onClick={() => {
        if (fileConflict) setReplacement({ path, revision });
        else saveFile(path, revision);
      }}>Save file</Button></SettingsActions>
    </SettingsGroup>
    <SettingsActions><Button variant="ghost" onClick={snapshot.refresh} disabled={busy}>Refresh</Button>
      <Button variant="ghost" disabled={disabled || !snapshot.data?.versionId} onClick={() => setClearing(true)}>Clear cloud defaults</Button></SettingsActions>
    <Dialog open={replacement !== null} onOpenChange={open => { if (!open) setReplacement(null); }}>
      <DialogContent><DialogHeader><DialogTitle>Replace saved environment file?</DialogTitle>
        <DialogDescription>The new contents will replace the saved defaults for {replacement?.path}.</DialogDescription></DialogHeader><DialogBody />
        <DialogFooter><Button variant="secondary" onClick={() => setReplacement(null)}>Cancel</Button>
          <Button disabled={disabled} onClick={() => {
            if (replacement) saveFile(replacement.path, replacement.revision);
            setReplacement(null);
          }}>Replace file</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={copying} onOpenChange={open => { if (!open) setCopying(false); }}>
      <DialogContent><DialogHeader><DialogTitle>Copy from this Mac</DialogTitle>
        <DialogDescription>Choose Local variables to save as private cloud defaults for {repository.owner}/{repository.name}.</DialogDescription></DialogHeader>
        <DialogBody aria-busy={choices === null && !listError}>
          {listError ? <p className="text-red-text m-0 text-xs" role="alert">{listError}</p>
            : choices?.length === 0 ? <p className="text-fg2 m-0 text-xs">No Local variables are saved on this Mac.</p>
            : choices && <ul aria-label="Local variables" className="m-0 flex max-h-72 list-none flex-col overflow-y-auto p-0">
              {choices.map(choice => <li key={choice.name} className="border-border2 border-b last:border-b-0">
                <label className={`flex min-h-9 items-center gap-2.5 ${choice.selectable ? "cursor-pointer" : ""}`}>
                  <Checkbox checked={ticked.has(choice.name)} disabled={!choice.selectable || busy} onChange={() => setTicked(current => {
                    const next = new Set(current);
                    if (!next.delete(choice.name)) next.add(choice.name);
                    return next;
                  })} />
                  <span className={`min-w-0 flex-1 truncate font-mono text-xs ${choice.selectable ? "text-fg1" : "text-fg3"}`}>{choice.name}</span>
                  {choice.note && <span className="text-fg3 text-3xxs shrink-0 leading-4">{LOCAL_VARIABLE_NOTES[choice.note]}</span>}
                </label>
              </li>)}
            </ul>}
          {error && copying && <p className="text-red-text m-0 mt-2 text-xs" role="alert">{error}</p>}
        </DialogBody>
        <DialogFooter><Button variant="secondary" onClick={() => setCopying(false)}>Cancel</Button>
          <Button variant="primary" disabled={disabled || ticked.size === 0} onClick={() => {
            const names = [...ticked];
            void run(s => copyLocalVariables(key, revision, names, s), () => { setCopying(false); setAdded(names.length); });
          }}>Save {ticked.size} {ticked.size === 1 ? "variable" : "variables"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={clearing} onOpenChange={setClearing}><DialogContent><DialogHeader><DialogTitle>Clear cloud defaults?</DialogTitle>
      <DialogDescription>New workspaces will have no saved variables or environment files. Existing workspaces keep their pinned version.</DialogDescription></DialogHeader><DialogBody />
      <DialogFooter><Button variant="secondary" onClick={() => setClearing(false)}>Cancel</Button><Button disabled={disabled} onClick={() => void run(s => saveCloudEnvironment(key, { expectedRevision: revision, clear: true }, s), () => { setClearing(false); setName(""); setValue(""); setSavedLines(0); setFile(null); setFileGeneration(g => g + 1); })}>Clear defaults</Button></DialogFooter>
    </DialogContent></Dialog>
  </div>;
}
