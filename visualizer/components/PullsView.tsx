'use client';

import { useEffect, useState } from 'react';
import type { Index, IssueRef, Manifest } from '@contract';
import { refreshLive, usePulls, type Checks, type LiveState, type ShownPull } from '@/lib/live';
import { go } from '@/lib/route';
import { HOW, STATUS, TONE, ago, reasonWords } from '@/lib/words';
import { Avatar, Dot, Head, Seg } from './bits';

/** Pull requests (policy 5.40): open ones, and those closed in the last `pullDays` days, with their
 * checks and issues as GitHub says now; their records when the build has their page. */
export function PullsView({ index, manifest, selected, onSelect }: { index: Index; manifest: Manifest; selected?: string; onSelect: (key?: string) => void }) {
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const { pulls: all, live } = usePulls(index.pulls, manifest.repository, true);
  const days = index.pullDays ?? 30;
  const open = all.filter(p => p.state === 'open'), closed = all.filter(p => p.state !== 'open');
  const list = tab === 'open' ? open : closed;
  const running = open.filter(p => p.checks?.state === 'running').length, failed = open.filter(p => p.checks?.state === 'failed').length;
  const pick = (key: string) => onSelect(selected === key ? undefined : key);
  const row = (p: ShownPull) => {
    const key = `pull:${p.number}`;
    const note = p.change ? p.change.reasons[0] && reasonWords(p.change.reasons[0]) : pageless(p, manifest.snapshot.readAt);
    return (
      <tr key={p.number} className={`click ${selected === key ? 'on' : ''}`} onClick={() => p.change ? go({ view: 'change', id: p.change.id }) : pick(key)}>
        <td><span className="lead"><Dot status={p.change?.status ?? 'none'} /><span><code>#{p.number}</code> {p.title}{p.draft && <> <span className="tag">draft</span></>}</span></span>
          <div className="note">{p.branch && <code>{p.branch}</code>}{p.branch && note && ' · '}{note}</div></td>
        <td className="nowrap">{tab === 'open' ? <CheckBadge checks={p.checks} /> : closedWords(p)}</td>
        <td onClick={e => e.stopPropagation()}><IssueChips issues={p.issues} selected={selected} onSelect={onSelect} wrap /></td>
        <td className="small muted nowrap">{ago(p.updatedAt)}</td>
        <td className="num">{p.change ? p.change.commits : <span className="muted">—</span>}</td>
        <td className="num">{p.change?.sessions || <span className="muted">—</span>}</td>
        <td><Avatar name={p.author} /></td>
      </tr>
    );
  };

  return (
    <>
      <div className="card">
        <span className="kicker">Open, and closed in the last {days} days, with their checks</span><h1>Pull requests</h1>
        <div className="facts">
          <span><b>{open.length}</b> open</span>
          {liveRead(live) && <><span><b>{running}</b> with checks running</span><span className={failed ? 't-bad' : ''}><b>{failed}</b> with checks failed</span></>}
          <span><b>{closed.length}</b> closed in the last {days} days</span>
        </div>
        <div style={{ marginTop: 10 }}><LiveNote live={live} builtAt={manifest.snapshot.readAt} /></div>
      </div>
      <div className="card">
        <Head title={tab === 'open' ? 'Open' : `Closed in the last ${days} days`} sub="Most recently updated first · click one">
          <span className="spacer" />
          <Seg label="Pull requests" value={tab} options={[['open', `Open ${open.length}`], ['closed', `Closed ${closed.length}`]]} onChange={setTab} />
        </Head>
        {list.length ? (
          <table className="pulls">
            <thead><tr><th>Pull request</th><th>{tab === 'open' ? 'Checks' : 'How it closed'}</th><th>Issues</th><th>Updated</th><th>Commits</th><th>Sessions</th><th>By</th></tr></thead>
            <tbody>{list.map(row)}</tbody>
          </table>
        ) : <p className="small muted">{tab === 'open' ? 'No pull request is open.' : `No pull request closed in the last ${days} days.`}</p>}
      </div>
    </>
  );
}

const liveRead = (live: LiveState) => !!live.answer && 'pulls' in live.answer;

/** Why a pull request has no page here, in a few words. */
function pageless(p: ShownPull, builtAt: string): string {
  if (p.state === 'closed') return 'closed without merging; its records stay on the remote';
  if (p.fork) return 'from a fork: its commits are not in this repository\'s branches';
  if (p.state === 'merged') return (p.closedAt ?? '') > builtAt ? 'merged after this build: its page comes with the next one' : 'main\'s line in this build does not name it';
  return p.fresh ? 'new: its commits and sessions come with the next build' : 'no page in this build yet';
}

const closedWords = (p: ShownPull) => p.state === 'merged'
  ? <span className="small">merged{p.how && p.how !== 'unknown' ? ` · ${HOW[p.how]}` : ''}</span>
  : <span className="small muted">closed, not merged</span>;

const stateWords = (p: ShownPull) => p.state === 'merged' ? 'merged' : p.state === 'closed' ? 'closed without merging' : p.draft ? 'open, a draft' : 'open';

/** A pull request's checks, as GitHub reports them for its newest commit. */
export function CheckBadge({ checks, long = false }: { checks?: Checks; long?: boolean }) {
  if (!checks) return <span className="muted small">—</span>;
  if (checks.state === 'none') return <span className="check off">no checks</span>;
  if (checks.state === 'running') return <span className="check run"><span className="spin" />checks running · {checks.done} of {checks.total}</span>;
  if (checks.state === 'failed') return <span className="check fail">✕ {long ? `${checks.failed.join(', ')} failed` : `${checks.failed.length} of ${checks.total} failed`}</span>;
  return <span className="check pass">✓ checks passed</span>;
}

/** Where the list comes from: GitHub now, or the build, and why. "read 12 s ago" moves on by itself. */
export function LiveNote({ live, builtAt }: { live: LiveState; builtAt: string }) {
  const [, tick] = useState(0);
  useEffect(() => { const timer = setInterval(() => tick(n => n + 1), 1_000); return () => clearInterval(timer); }, []);
  const answer = live.answer;
  const refresh = <button className="plain refresh" onClick={refreshLive} disabled={live.reading}>{live.reading ? 'Reading…' : 'Refresh'}</button>;
  if (!answer) return <span className="livenote">{live.reading ? 'Asking GitHub…' : `As GitHub listed them when this build ran, ${ago(builtAt)}.`}</span>;
  if ('pulls' in answer) {
    const seconds = Math.max(0, Math.round((Date.now() - Date.parse(answer.readAt)) / 1000));
    const when = seconds < 60 ? `${seconds} s ago` : ago(answer.readAt);
    return (
      <span className="row" style={{ gap: 10 }}>
        <span className="livenote"><span className="pulse" />live from GitHub · read {when}{answer.source === 'anonymous' ? ', without a sign-in' : ', as you'}</span>{refresh}
        {answer.source === 'anonymous' && <span className="small muted">Linked issues are the build&apos;s: GitHub shows them only to a signed-in reader.</span>}
      </span>
    );
  }
  const why = {
    permissions: 'the sign-in app may not read pull requests yet: its admin adds read access to Pull requests, Checks, Commit statuses and Issues (wisdom commits deploy says how), and the owner approves it.',
    limit: `GitHub's limit for reading without a sign-in (60 an hour) is used up${answer.resetAt ? `; it comes back ${new Date(answer.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}.`,
    'not-found': 'GitHub does not show this repository without a sign-in.',
    unreachable: 'GitHub could not be asked just now.',
  }[answer.unavailable];
  return <span className="row" style={{ gap: 10 }}><span className="small muted">As GitHub listed them when this build ran, {ago(builtAt)}: {why}</span>{refresh}</span>;
}

/** An issue each: a click shows it in the panel, with every pull request linked to it. */
export function IssueChips({ issues, selected, onSelect, wrap = false }: { issues: IssueRef[]; selected?: string; onSelect: (key?: string) => void; wrap?: boolean }) {
  if (!issues.length) return <span className="muted small">none</span>;
  return (
    <span className="row" style={{ gap: 4, flexWrap: wrap ? 'wrap' : 'nowrap' }}>
      {issues.map(i => (
        <button key={i.number} className={`issue ${i.state} ${selected === `issue:${i.number}` ? 'on' : ''}`} title={`${i.title} · ${i.state}`}
          onClick={() => onSelect(selected === `issue:${i.number}` ? undefined : `issue:${i.number}`)}><span className="ring" />#{i.number}</button>
      ))}
    </span>
  );
}

/** The panel for a pull request the build has no page for: what GitHub says about it. */
export function PullPanel({ pull, live, builtAt, selected, onSelect }: { pull: ShownPull; live: LiveState; builtAt: string; selected?: string; onSelect: (key?: string) => void }) {
  return (
    <>
      <span className="kicker">Pull request · {stateWords(pull)}</span>
      <h3>#{pull.number} {pull.title}</h3>
      <div className="row small" style={{ margin: '8px 0 12px', gap: 6 }}><Avatar name={pull.author} /> {pull.author}
        <span className="muted">· {pull.branch && <code>{pull.branch}</code>} · updated {ago(pull.updatedAt)}</span></div>
      {pull.state === 'open' && pull.checks && <div style={{ marginBottom: 12 }}><CheckBadge checks={pull.checks} long /></div>}
      <table className="kv small"><tbody>
        <tr><td>Issues</td><td><IssueChips issues={pull.issues} selected={selected} onSelect={onSelect} wrap /></td></tr>
        {pull.closedAt && <tr><td>{pull.state === 'merged' ? 'Merged' : 'Closed'}</td><td>{ago(pull.closedAt)}</td></tr>}
      </tbody></table>
      <div className="pending" style={{ marginTop: 14 }}>{
        pull.state === 'closed' ? 'Closed without merging, so its commits never reached main. Their records and sessions stay on the remote; this page shows only what GitHub says about it.'
        : pull.state === 'merged' ? ((pull.closedAt ?? '') > builtAt ? 'Merged after this build: its page, with its commits and sessions, comes with the next build.' : 'Merged, but main\'s line in this build does not name it, so it has no page here.')
        : pull.fork ? 'From a fork: its commits are not in this repository\'s branches, so the build has no page for it.'
        : pull.fresh ? 'Opened after the last build. GitHub tells this page it exists and how its checks are going; its commits, records and sessions come with the next build.'
        : 'Its branch was not read by this build: its commits, records and sessions come with the next one.'}</div>
      <div style={{ marginTop: 12 }}><LiveNote live={live} builtAt={builtAt} /></div>
    </>
  );
}

/** An issue, and every pull request linked to it: the way back from an issue to the work. */
export function IssuePanel({ number, pulls, days, onSelect }: { number: number; pulls: ShownPull[]; days: number; onSelect: (key?: string) => void }) {
  const linked = pulls.filter(p => p.issues.some(i => i.number === number));
  const issue = linked.flatMap(p => p.issues).find(i => i.number === number);
  if (!issue) return null;
  return (
    <>
      <span className="kicker">Issue · {issue.state}</span>
      <h3>#{issue.number} {issue.title}</h3>
      <span className="kicker" style={{ marginTop: 14 }}>Pull requests linked to it</span>
      {linked.map(p => (
        <div key={p.number} className="row small" style={{ margin: '8px 0', gap: 8 }}>
          <Dot status={p.change?.status ?? 'none'} />
          <button className="pos" onClick={() => p.change ? go({ view: 'change', id: p.change.id }) : onSelect(`pull:${p.number}`)}>#{p.number}</button>
          <span>{p.title} <span className="muted">· {stateWords(p)}</span>{p.change && <span className={`t-${TONE[p.change.status]}`}> · {STATUS[p.change.status]}</span>}</span>
          {p.state === 'open' && p.checks && <CheckBadge checks={p.checks} />}
        </div>
      ))}
      <p className="small muted" style={{ marginTop: 12 }}>Only pull requests open, or closed in the last {days} days, are here.</p>
    </>
  );
}
