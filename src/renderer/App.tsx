import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AppState, DownloadView, NetworkView } from '../shared/types.js';
import * as format from './format.js';

export function App() {
  const [state, setState] = useState<AppState>();

  useEffect(() => {
    const stop = window.app.onState(setState);
    void window.app.getState().then((first) => setState((now) => now ?? first));
    return stop;
  }, []);

  if (!state) return null;
  const running = state.downloads.find((d) => d.status === 'running');
  const others = state.downloads.filter((d) => d !== running);

  return (
    <main>
      <Combine state={state} />
      <Connections networks={state.networks} vpn={state.vpn} live={state.combine.on || !!running} />
      <section>
        <h2>Download one file</h2>
        <p className="lead">Splits a single file across all your connections, which Combine cannot do in a browser.</p>
        <AddLink />
        {running && <ActiveDownload download={running} networks={state.networks} />}
      </section>
      {others.length > 0 && (
        <section>
          <h2>Downloads</h2>
          <ul className="list">
            {others.map((d) => (
              <DownloadRow key={d.id} download={d} noNetwork={!state.networks.some((n) => n.enabled)} />
            ))}
          </ul>
        </section>
      )}
      <footer>
        <span>
          Saving to <strong>{state.folder}</strong>
        </span>
        <button className="quiet" onClick={() => void window.app.chooseFolder()}>
          Change folder
        </button>
        <span className="version">Version {state.version}</span>
        <button className="quiet" disabled={!!state.update} onClick={() => void window.app.checkForUpdates()}>
          {state.update ?? 'Check for updates'}
        </button>
      </footer>
    </main>
  );
}

function Combine({ state }: { state: AppState }) {
  const { combine } = state;
  const [error, setError] = useState<string>();
  const count = state.networks.filter((n) => n.enabled).length;
  const speed = state.networks.reduce((sum, n) => sum + (n.enabled ? (n.live?.speed ?? 0) : 0), 0);

  let note: string;
  if (!combine.on) {
    note = count > 1 ? `${count} connections ready to combine.` : 'Add a second connection below to get more speed.';
  } else if (count < 2) note = 'On, but there is only one connection. Add another one below.';
  else if (combine.steam) note = `Steam is downloading over ${count} connections.`;
  else note = `Apps are using ${count} connections together. If Steam was already open, restart it.`;

  return (
    <section className="combine">
      <button
        className={combine.on ? 'big on' : 'big'}
        disabled={combine.busy}
        onClick={async () => setError(await window.app.setCombine(!combine.on))}
      >
        {combine.on ? 'Stop' : 'Combine'}
      </button>
      <div>
        <h1>{combine.on ? format.speed(speed) : 'Not combined'}</h1>
        <p className={error ? 'problem' : 'muted'} role="status">
          {error ?? note}
        </p>
      </div>
    </section>
  );
}

function AddLink() {
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  /** The last copied link we filled in, so clearing the box keeps it clear. */
  const offered = useRef<string>(undefined);

  // Copy a link anywhere, switch to the app, and it is already filled in.
  useEffect(() => {
    const fill = async () => {
      const link = await window.app.clipboardLink();
      if (!link || link === offered.current || input.current?.value) return;
      offered.current = link;
      setUrl(link);
    };
    void fill();
    window.addEventListener('focus', fill);
    return () => window.removeEventListener('focus', fill);
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const link = url.trim();
    if (!link) {
      setError('Copy a download link first, then paste it here.');
      input.current?.focus();
      return;
    }
    const problem = await window.app.add(link);
    setError(problem);
    if (!problem) {
      offered.current = link;
      setUrl('');
    }
  };

  return (
    <form onSubmit={submit}>
      <div className="add">
        <input
          id="url"
          aria-label="Download link"
          ref={input}
          value={url}
          placeholder="Paste a download link"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={!!error}
          aria-describedby={error ? 'url-error' : undefined}
          onChange={(e) => {
            setUrl(e.target.value);
            setError(undefined);
          }}
        />
        <button className="primary">Download</button>
      </div>
      {error && (
        <p id="url-error" className="problem" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function ActiveDownload({ download: d, networks }: { download: DownloadView; networks: NetworkView[] }) {
  const percent = d.size ? Math.floor((d.done / d.size) * 100) : undefined;
  const offline = !networks.some((n) => n.enabled);
  let note: string;
  if (networks.length === 0) note = 'Waiting for an internet connection';
  else if (offline) note = 'Waiting. Turn on a connection below';
  else if (d.speed === 0) note = d.done > 0 ? 'Reconnecting' : 'Starting';
  else if (d.etaSeconds !== undefined) note = `${format.time(d.etaSeconds)} left`;
  else note = 'Downloading';

  return (
    <section className="card" aria-label="Current download">
      <div className="row">
        <h3 className="file" title={d.file}>
          {d.file}
        </h3>
        <button className="quiet" onClick={() => void window.app.cancel(d.id)}>
          Cancel
        </button>
      </div>
      <p className="speed">{format.speed(d.speed)}</p>
      <div
        className="bar"
        role="progressbar"
        aria-label="Progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <progress value={d.done} max={d.size || 1} aria-hidden />
      </div>
      <div className="row muted">
        <span>
          {percent !== undefined && <strong>{percent}%</strong>} {format.size(d.done)}
          {d.size ? ` of ${format.size(d.size)}` : ''}
        </span>
        <span>{note}</span>
      </div>
      {d.webPage && <p className="note">This link opens a web page, not a file. Copy the link of the download button instead.</p>}
    </section>
  );
}

const LIMITS = [0, 0.5, 1, 2, 5, 10, 25];

function Connections({ networks, vpn, live }: { networks: NetworkView[]; vpn: boolean; live: boolean }) {
  const fastest = Math.max(1, ...networks.map((n) => n.live?.speed ?? 0));
  return (
    <section>
      <h2>Your connections</h2>
      {networks.length > 0 ? (
        <ul className="list">
          {networks.map((n) => (
            <Connection key={n.name} network={n} fastest={fastest} live={live} />
          ))}
        </ul>
      ) : (
        <p className="empty">No internet connection found. Connect to Wi-Fi and it will show up here.</p>
      )}
      {networks.length < 2 && <AddPhone />}
      {vpn && (
        <p className="note">Your VPN is on, but combined traffic uses your normal connections and does not go through it.</p>
      )}
    </section>
  );
}

function Connection({ network: n, fastest, live }: { network: NetworkView; fastest: number; live: boolean }) {
  const label = format.networkLabel(n);
  const speed = n.enabled ? (n.live?.speed ?? 0) : 0;
  let status: string;
  if (!n.enabled) status = 'Off';
  else if (!live) status = 'Ready';
  else if (n.live?.status === 'failed') status = 'Not working';
  else if (n.live?.status === 'retrying') status = 'Reconnecting';
  else status = format.speed(speed);

  return (
    <li className="connection" data-color={n.color % 8}>
      <span className="dot" aria-hidden />
      <span className="name" title={n.name}>
        {label}
      </span>
      <span className="value">{status}</span>
      <label className="limit">
        <span className="hidden">Speed limit for {label}</span>
        <select
          value={n.limit / format.MB}
          disabled={!n.enabled}
          onChange={(e) => void window.app.setNetwork(n.name, { limit: Number(e.target.value) * format.MB })}
        >
          {LIMITS.map((l) => (
            <option key={l} value={l}>
              {l === 0 ? 'No limit' : `Max ${l} MB/s`}
            </option>
          ))}
        </select>
      </label>
      <input
        type="checkbox"
        role="switch"
        className="switch"
        aria-label={`Use ${label}`}
        checked={n.enabled}
        onChange={(e) => void window.app.setNetwork(n.name, { enabled: e.target.checked })}
      />
      {live && <progress className="meter" value={speed} max={fastest} aria-hidden />}
    </li>
  );
}

function AddPhone() {
  return (
    <details>
      <summary>Add your phone&apos;s internet</summary>
      <ol>
        <li>Connect your phone to this PC with its USB cable.</li>
        <li>Turn off Wi-Fi on the phone, so it uses mobile data.</li>
        <li>
          <strong>Android:</strong> Settings, Hotspot &amp; tethering, turn on USB tethering.
          <br />
          <strong>iPhone:</strong> Settings, Personal Hotspot, turn on Allow Others to Join. Windows also needs the
          Apple Devices app from the Microsoft Store.
        </li>
      </ol>
      <p>It appears above by itself, at any time. This uses your mobile data.</p>
    </details>
  );
}

function DownloadRow({ download: d, noNetwork }: { download: DownloadView; noNetwork: boolean }) {
  let text: string;
  if (d.status === 'done') {
    text = `Done. ${format.size(d.size ?? d.done)} in ${format.time(d.seconds ?? 0)}`;
    if (d.webPage) text += '. This was a web page, not a file.';
  } else if (d.status === 'failed') text = d.error ?? 'Failed';
  else if (d.status === 'cancelled') text = 'Cancelled';
  else text = noNetwork ? 'Waiting for an internet connection' : 'Next in line';

  const act = (action: 'cancel' | 'retry' | 'remove' | 'showInFolder') => () => void window.app[action](d.id);
  return (
    <li className="download">
      <div className="grow">
        <p className="file" title={d.file}>
          {d.file}
        </p>
        <p className={d.status === 'failed' ? 'problem' : 'muted'}>{text}</p>
      </div>
      {d.status === 'done' && <button onClick={act('showInFolder')}>Show in folder</button>}
      {(d.status === 'failed' || d.status === 'cancelled') && <button onClick={act('retry')}>Try again</button>}
      <button className="quiet" onClick={act(d.status === 'waiting' ? 'cancel' : 'remove')}>
        {d.status === 'waiting' ? 'Cancel' : 'Remove'}
      </button>
    </li>
  );
}
