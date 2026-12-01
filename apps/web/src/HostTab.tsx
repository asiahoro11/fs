import { useEffect, useRef, useState } from 'react';
import { api, type HostStatus } from './api';
import { formatSize } from './format';
import { useT } from './i18n';
import { useToast } from './ui';

const POLL_MS = 5000;
const HISTORY = 60; // 5 minutes of samples

function duration(sec: number, t: (k: 'dayShort' | 'hourShort' | 'minuteShort', v?: Record<string, number>) => string): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return [d && t('dayShort', { n: d }), (d || h) && t('hourShort', { n: h }), t('minuteShort', { n: m })].filter(Boolean).join(' ');
}

/** Tiny inline trend line for a 0-100 series. */
function Sparkline({ values, label }: { values: number[]; label: string }) {
  const w = 120;
  const h = 28;
  const pts = values.map((v, i) => `${(i / Math.max(1, HISTORY - 1)) * w},${h - (Math.min(100, Math.max(0, v)) / 100) * h}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label} preserveAspectRatio="none">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** Half-donut gauge: 0-100 along a semicircle, `text` in the middle, red when `warn`. */
function Gauge({ pct, text, label, warn }: { pct: number; text: string; label: string; warn?: boolean }) {
  const v = Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
  const arc = 'M 10 60 A 50 50 0 0 1 110 60'; // centre (60,60), radius 50: the top half of a circle
  return (
    <svg className={warn ? 'gauge warn' : 'gauge'} viewBox="0 0 120 72" role="img" aria-label={`${label}: ${text}`}>
      <path d={arc} className="gauge-track" pathLength={100} />
      {v > 0 && <path d={arc} className="gauge-fill" pathLength={100} strokeDasharray={`${v} 100`} />}
      <text x="60" y="56" textAnchor="middle" className="gauge-text">
        {text}
      </text>
    </svg>
  );
}

/** Live view of the machine the server runs on: refreshes every few seconds while the tab is visible. */
export function HostTab() {
  const { t, err } = useT();
  const toast = useToast();
  const [s, setS] = useState<HostStatus | null>(null);
  const [cpuHist, setCpuHist] = useState<number[]>([]);
  const [memHist, setMemHist] = useState<number[]>([]);
  const failed = useRef(false);

  useEffect(() => {
    let live = true;
    let busy = false;
    const load = async () => {
      if (busy || document.hidden) return; // do not stack requests, do not poll a hidden tab
      busy = true;
      try {
        const r = await api.adminHost();
        if (!live) return;
        failed.current = false;
        setS(r);
        setCpuHist((h) => [...h, r.cpu.usagePct].slice(-HISTORY));
        setMemHist((h) => [...h, r.memory.total ? (r.memory.used / r.memory.total) * 100 : 0].slice(-HISTORY));
      } catch (e) {
        if (live && !failed.current) toast(err(e), 'error'); // once, not every 5 seconds
        failed.current = true;
      } finally {
        busy = false;
      }
    };
    void load();
    const timer = setInterval(load, POLL_MS);
    const onVisible = () => !document.hidden && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!s) return <p className="muted pad">{t('loading')}</p>;
  const memPct = s.memory.total ? (s.memory.used / s.memory.total) * 100 : 0;
  const diskPct = s.disk && s.disk.total ? ((s.disk.total - s.disk.free) / s.disk.total) * 100 : 0;
  const dur = (sec: number) => duration(sec, t as never);
  const warnText = (w: string) => (t as (k: string) => string)(`hostWarn_${w}`);

  return (
    <div className="host-status">
      {s.warnings.length > 0 && (
        <div className="notice conflict" role="alert">
          <strong>{t('hostWarnings')}</strong>
          <ul>
            {s.warnings.map((w) => (
              <li key={w}>{warnText(w)}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="stats">
        <div className="stat wide">
          <small>{t('hostCpu')}</small>
          <Gauge pct={s.cpu.usagePct} text={`${s.cpu.usagePct}%`} label={t('hostCpu')} warn={s.cpu.usagePct >= 90} />
          <Sparkline values={cpuHist} label={t('hostCpu')} />
          <div className="cores" aria-hidden="true">
            {s.cpu.perCore.map((c, i) => (
              <span key={i} title={`#${i + 1}: ${c}%`} style={{ height: `${Math.max(2, c * 0.24)}px` }} />
            ))}
          </div>
        </div>
        <div className="stat wide">
          <small>{t('hostMemory')}</small>
          <Gauge pct={memPct} text={`${Math.round(memPct)}%`} label={t('hostMemory')} warn={memPct >= 92} />
          <strong>
            {formatSize(s.memory.used)} / {formatSize(s.memory.total)}
          </strong>
          <Sparkline values={memHist} label={t('hostMemory')} />
        </div>
        <div className="stat wide">
          <small>{t('hostDisk')}</small>
          {s.disk ? (
            <>
              <Gauge pct={diskPct} text={`${Math.round(diskPct)}%`} label={t('hostDisk')} warn={s.warnings.some((w) => w.startsWith('disk_'))} />
              <strong>
                {t('hostFree', { size: formatSize(s.disk.free) })} / {formatSize(s.disk.total)}
              </strong>
              <small className="muted" title={s.disk.path}>
                {t('hostDataDisk')}
              </small>
            </>
          ) : (
            <strong>—</strong>
          )}
        </div>
        <div className="stat wide">
          <small>{t('hostLoad')}</small>
          {/* 100% = every core busy; red above 1.5 per core, the same point where the warning appears */}
          <Gauge
            pct={s.host.cpuCount > 0 ? (s.host.load[0] / s.host.cpuCount) * 100 : 0}
            text={String(s.host.load[0])}
            label={t('hostLoad')}
            warn={s.host.cpuCount > 0 && s.host.load[0] > s.host.cpuCount * 1.5}
          />
          <strong>{s.host.load.join(' · ')}</strong>
          <small className="muted">{t('hostLoadNote', { n: s.host.cpuCount })}</small>
        </div>
        <div className="stat">
          <small>{t('hostUptime')}</small>
          <strong>{dur(s.host.uptimeSec)}</strong>
          <small className="muted">{t('hostProcessUptime', { time: dur(s.process.uptimeSec) })}</small>
        </div>
      </div>

      <div className="host-grid">
        <section>
          <h2 className="share-subhead">{t('hostMachine')}</h2>
          <dl className="kv">
            <dt>{t('hostName')}</dt>
            <dd>{s.host.hostname}</dd>
            <dt>{t('hostOs')}</dt>
            <dd>
              {s.host.platform} {s.host.release} ({s.host.arch})
            </dd>
            <dt>{t('hostCpuModel')}</dt>
            <dd>
              {s.host.cpuModel} × {s.host.cpuCount}
            </dd>
          </dl>
        </section>
        <section>
          <h2 className="share-subhead">{t('hostProcess')}</h2>
          <dl className="kv">
            <dt>Node.js</dt>
            <dd>
              {s.process.node} (pid {s.process.pid})
            </dd>
            <dt>{t('hostRss')}</dt>
            <dd>{formatSize(s.process.rss)}</dd>
            <dt>{t('hostHeap')}</dt>
            <dd>
              {formatSize(s.process.heapUsed)} / {formatSize(s.process.heapTotal)}
            </dd>
            <dt>{t('hostLag')}</dt>
            <dd>
              p50 {s.process.eventLoopLagMs.p50} ms · p99 {s.process.eventLoopLagMs.p99} ms · max {s.process.eventLoopLagMs.max} ms
            </dd>
          </dl>
        </section>
        <section>
          <h2 className="share-subhead">{t('hostStorage')}</h2>
          <dl className="kv">
            <dt>{t('hostDatabase')}</dt>
            <dd>
              {s.storage.databaseEngine === 'postgres' ? 'PostgreSQL' : 'SQLite'} · {formatSize(s.storage.databaseBytes)}
            </dd>
            <dt>{t('adminBlobs')}</dt>
            <dd>
              {s.storage.blobCount} · {formatSize(s.storage.blobBytes)}
            </dd>
            <dt>{t('hostStaging')}</dt>
            <dd>{formatSize(s.storage.stagingBytes)}</dd>
          </dl>
        </section>
        <section>
          <h2 className="share-subhead">{t('hostActivity')}</h2>
          <dl className="kv">
            <dt>{t('hostSessions')}</dt>
            <dd>{s.activity.activeSessions}</dd>
            <dt>{t('hostUploads')}</dt>
            <dd>{s.activity.openUploads}</dd>
            <dt>{t('hostRequests')}</dt>
            <dd>
              {s.activity.requests} <span className="muted">({t('hostSince', { time: dur(s.activity.sinceSec) })})</span>
            </dd>
            <dt>{t('hostErrors')}</dt>
            <dd>
              4xx {s.activity.clientErrors} · 5xx {s.activity.serverErrors}
            </dd>
          </dl>
        </section>
        <section>
          <h2 className="share-subhead">{t('hostChecks')}</h2>
          <ul className="checks">
            {s.checks.map((c) => (
              <li key={c.id} className={c.ok ? 'ok' : 'bad'}>
                <span aria-hidden="true">{c.ok ? '●' : '✕'}</span> {(t as (k: string) => string)(`hostCheck_${c.id}`)}
                {c.ok && c.ms !== null && <span className="muted"> · {c.ms} ms</span>}
                {!c.ok && c.detail && <span className="muted"> · {c.detail}</span>}
              </li>
            ))}
          </ul>
        </section>
      </div>
      <p className="muted small pad">{t('hostRefreshNote', { s: POLL_MS / 1000 })}</p>
    </div>
  );
}
