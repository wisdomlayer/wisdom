'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { firstPrompt, view as read, type Project, type ProjectStats, type Session } from '@/lib/api';
import { Overview } from './Overview';
import { SessionList } from './SessionList';
import { WorkTree } from './WorkTree';
import { HealthStrip } from './HealthStrip';
import { DeleteDialog } from './DeleteDialog';
import { DisplayMenu, HarnessBadge, LiveBadge, Wordmark, projectName, shortPath } from './bits';

type Live = { status: 'connecting' | 'live' | 'offline'; readVersion?: number; error?: string };

function useLive(): Live {
  const [live, setLive] = useState<Live>({ status: 'connecting' });
  useEffect(() => {
    const source = new EventSource('/api/live');
    source.addEventListener('state', event => setLive(JSON.parse((event as MessageEvent).data)));
    source.onerror = () => setLive(current => ({ ...current, status: 'offline', error: 'Usage server unreachable' }));
    return () => source.close();
  }, []);
  return live;
}

/** Each session's first prompt, read once: it never changes after it is recorded.
 * ponytail: one capture read per session; a title field on the project view would be cheaper.
 */
function useSessionTitles(sessions?: Session[]): Map<string, string> {
  const [titles, setTitles] = useState(new Map<string, string>());
  const tried = useRef(new Set<string>());
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const { captureId, requests } of sessions ?? []) {
        if (cancelled) return;
        if (!requests || tried.current.has(captureId)) continue;
        tried.current.add(captureId);
        const title = await firstPrompt(captureId).catch(() => undefined);
        if (title) setTitles(current => new Map(current).set(captureId, title));
      }
    })();
    return () => { cancelled = true; };
  }, [sessions]);
  return titles;
}

/** URL holds the view state, so a refresh or a shared link reopens the same session. */
function useUrlState() {
  const read = () => {
    const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search);
    return { workspace: params.get('w') ?? undefined, capture: params.get('c') ?? undefined, harness: params.get('h') ?? undefined };
  };
  // Start empty so server and browser render the same markup, then read the URL.
  const [state, setState] = useState<ReturnType<typeof read>>({ workspace: undefined, capture: undefined, harness: undefined });
  useEffect(() => {
    setState(read());
    const onPop = () => setState(read()); window.addEventListener('popstate', onPop); return () => window.removeEventListener('popstate', onPop);
  }, []);
  const update = useCallback((next: Partial<ReturnType<typeof read>>) => {
    setState(current => {
      const merged = { ...current, ...next };
      const params = new URLSearchParams();
      if (merged.workspace) params.set('w', merged.workspace);
      if (merged.capture) params.set('c', merged.capture);
      if (merged.harness) params.set('h', merged.harness);
      window.history.pushState(null, '', params.size ? `?${params}` : window.location.pathname);
      return merged;
    });
  }, []);
  return [state, update] as const;
}

export function Dashboard() {
  const live = useLive();
  const [view, setView] = useUrlState();
  const [projects, setProjects] = useState<Project[]>();
  const [stats, setStats] = useState<ProjectStats>();
  const [shared, setShared] = useState<Session[]>([]);
  const [error, setError] = useState<string>();
  // A delete removes rows without moving the version, so it asks for a fresh read itself.
  const [deletions, setDeletions] = useState(0);
  // The session drawer floats over the page; the main view always keeps the full width.
  const [drawer, setDrawer] = useState(false);
  // Picking sessions in the list to delete several at once; `reviewing`: the delete dialog is open.
  const [picked, setPicked] = useState<Set<string>>();
  const [reviewing, setReviewing] = useState<string[]>();
  useEffect(() => {
    if (!drawer || reviewing) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, reviewing]);

  // Refetch summaries only when the ledger revision moves.
  useEffect(() => {
    if (live.status !== 'live') return;
    read<{ projects: Project[] }>({ view: 'projects' }).then(result => { setProjects(result.projects); setError(undefined); }, e => setError(e.message));
    read<{ sessions: Session[] }>({ view: 'shared' }).then(result => setShared(result.sessions.filter(session => !session.fetched)), e => setError(e.message));
  }, [live.status, live.readVersion, deletions]);
  const workspace = view.workspace ?? projects?.[0]?.workspaceRoot;
  useEffect(() => {
    if (live.status !== 'live' || !workspace) return;
    read<ProjectStats>({ view: 'project', workspaceRoot: workspace }).then(setStats, e => setError(e.message));
  }, [live.status, live.readVersion, workspace, deletions]);

  // Most recently active first, the same order and time everywhere sessions are listed.
  const sessions = useMemo(() => (stats?.sessions ?? []).filter(s => !view.harness || s.harness === view.harness)
    .sort((a, b) => b.lastObservedAt.localeCompare(a.lastObservedAt)), [stats, view.harness]);
  // This project's own recording wins when a shared copy holds the same session.
  const selected = stats?.sessions.find(s => s.captureId === view.capture) ?? shared.find(s => s.captureId === view.capture);
  const everySession = useMemo(() => [...stats?.sessions ?? [], ...shared], [stats, shared]);
  const titles = useSessionTitles(everySession);
  // Ticks hold only to the list on screen: another filter or project starts again.
  useEffect(() => { setPicked(current => current && new Set()); }, [view.harness, workspace]);
  const pickable = sessions.filter(s => s.status !== 'recording');
  const ticked = sessions.filter(s => picked?.has(s.captureId)).map(s => s.captureId);
  const allTicked = pickable.length > 0 && ticked.length === pickable.length;
  const pick = (id: string) => setPicked(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // A session page keeps the list beside it, for moving between sessions; on a narrow
  // window (see .docked in globals.css) the list floats and closes once a session is picked.
  const shell = useRef<HTMLDivElement>(null);
  const narrow = () => (shell.current?.clientWidth ?? 0) < 1100;
  const inSession = Boolean(view.capture);
  useEffect(() => { setDrawer(inSession && !narrow()); }, [inSession]);
  // A new page starts at its top, not where the last one was scrolled to.
  const main = useRef<HTMLElement>(null);
  useEffect(() => { main.current?.scrollTo(0, 0); }, [view.capture]);

  return (
    <div className="shell" ref={shell}>
      <header className="topbar">
        <button className="drawer-toggle" aria-expanded={drawer} aria-controls="sessions-drawer" onClick={() => setDrawer(!drawer)}>
          <i className={`chevron ${drawer ? 'back' : ''}`} aria-hidden />Sessions</button>
        <button className="plain" title="Project overview" onClick={() => setView({ capture: undefined })}><Wordmark /></button>
        <span className="app-name">Usage</span>
        {projects && projects.length > 1
          ? <span className="select-wrap"><select className="project" value={workspace ?? ''} onChange={e => setView({ workspace: e.target.value, capture: undefined })}>
              {projects.map(p => <option key={p.workspaceRoot} value={p.workspaceRoot}>{shortPath(p.workspaceRoot)}</option>)}
            </select></span>
          : workspace && <button className="plain project-name" title={workspace} onClick={() => setView({ capture: undefined })}>{projectName(workspace)}</button>}
        <div className="spacer" />
        {live.status === 'live' && <HealthStrip recording={stats?.sessions.filter(s => s.status === 'recording').length ?? 0} />}
        <LiveBadge status={live.status} readVersion={live.readVersion} />
        <DisplayMenu />
      </header>

      {live.status === 'offline' && <div className="banner">Daemon offline: {live.error}. Start it with <code>wisdom daemon start</code>; this page reconnects by itself.</div>}
      {error && live.status === 'live' && <div className="banner">{error}</div>}

      <div className={`body ${inSession ? 'docked' : ''} ${drawer ? 'list-open' : ''}`}>
        {drawer && <div className="scrim" onClick={() => setDrawer(false)} aria-hidden />}
        <aside id="sessions-drawer" className={`sidebar ${drawer ? 'open' : ''}`} aria-hidden={!drawer} inert={!drawer}>
          <div className="filters">
            <button className={!view.harness ? 'chip on' : 'chip'} onClick={() => setView({ harness: undefined })}>All</button>
            {stats?.harnesses.map(h => (
              <button key={h.harness} className={view.harness === h.harness ? 'chip on' : 'chip'} onClick={() => setView({ harness: h.harness })}>
                <HarnessBadge harness={h.harness} compact /> {h.captures}
              </button>
            ))}
            {sessions.length > 0 && <button className={picked ? 'chip select on' : 'chip select'} aria-pressed={!!picked}
              title="Tick sessions to delete several at once" onClick={() => setPicked(picked ? undefined : new Set())}>{picked ? 'Done' : 'Select'}</button>}
            {picked && (
              <div className="pick-bar">
                <label><input type="checkbox" checked={allTicked} disabled={!pickable.length}
                  onChange={() => setPicked(allTicked ? new Set() : new Set(pickable.map(s => s.captureId)))} /> All</label>
                <span className="muted">{ticked.length ? `${ticked.length} selected` : 'Tick sessions'}</span>
                <button className="danger small" disabled={!ticked.length} onClick={() => setReviewing(ticked)}>Delete…</button>
              </div>
            )}
          </div>
          <SessionList sessions={sessions} titles={titles} selected={view.capture} picked={picked} onPick={pick}
            onSelect={capture => { setView({ capture }); if (narrow()) setDrawer(false); }} />
          {shared.length > 0 && <>
            <div className="list-heading">Shared with you · read-only, by share ID</div>
            <SessionList sessions={shared} titles={titles} selected={view.capture} onSelect={capture => { setView({ capture }); if (narrow()) setDrawer(false); }} />
          </>}
        </aside>

        {reviewing && <DeleteDialog sessions={reviewing} titles={titles} onClose={() => setReviewing(undefined)}
          onDeleted={deleted => {
            setReviewing(undefined); setPicked(undefined);
            if (view.capture && deleted.includes(view.capture)) setView({ capture: undefined });
            setDeletions(n => n + 1);
          }} />}

        <main className="main" ref={main}>
          {selected
            ? <WorkTree key={selected.captureId} session={selected} readVersion={live.readVersion} titles={titles} onBack={() => setView({ capture: undefined })}
                onOpen={capture => setView({ capture })} onDeleted={() => { setView({ capture: undefined }); setDeletions(n => n + 1); }} />
            : stats ? <Overview stats={stats} sessions={sessions} titles={titles} harness={view.harness} onOpen={capture => setView({ capture })}
                onDeleted={() => setDeletions(n => n + 1)} />
            : <div className="empty">{projects && !projects.length
              ? <>No sessions recorded here yet. Run <code>wisdom connect</code>, then start claude, codex or pi here.
                  {shared.length > 0 && <> {shared.length === 1 ? 'One session' : `${shared.length} sessions`} shared with you {shared.length === 1 ? 'is' : 'are'} under <button className="plain link" onClick={() => setDrawer(true)}>Sessions</button>.</>}</>
              : 'Loading…'}</div>}
        </main>
      </div>
    </div>
  );
}
