import React, { useEffect, useState } from 'react';
import { Check, Copy, Eye, EyeOff, Link2, RotateCcw, ShieldCheck, Terminal, Wifi, WifiOff } from 'lucide-react';
import {
  DEFAULT_LOCAL_BRIDGE_URL,
  getBridgeConfig,
  isHostedRemoteOrigin,
  probeBridgeHealth,
  resetBridgeConfig,
  setBridgeConfig,
  type BridgeConnectionState,
} from '../api/roomClient';
import { ModalDialog } from './ModalDialog';

interface BridgeModalProps {
  open: boolean;
  connectionState: BridgeConnectionState;
  bridgeCwd: string;
  onClose: () => void;
  onConnected: () => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

export const BridgeModal: React.FC<BridgeModalProps> = ({
  open,
  connectionState,
  bridgeCwd,
  onClose,
  onConnected,
  onNotify,
}) => {
  const [url, setUrl] = useState(() => getBridgeConfig().url || DEFAULT_LOCAL_BRIDGE_URL);
  const [token, setToken] = useState(() => getBridgeConfig().token);
  const [showToken, setShowToken] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const hostedOnline = isHostedRemoteOrigin();
  const startCmd = 'npm run bridge';

  useEffect(() => {
    if (!open) return;
    const cfg = getBridgeConfig();
    setUrl(cfg.url || (hostedOnline ? DEFAULT_LOCAL_BRIDGE_URL : ''));
    setToken(cfg.token);
    setProbeError(null);
  }, [open, hostedOnline]);

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(startCmd);
      setCopiedCmd(true);
      onNotify('success', 'Bridge start command copied');
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      onNotify('warn', 'Could not copy automatically — select the command manually.');
    }
  };

  const handleSaveAndTest = async (e: React.FormEvent) => {
    e.preventDefault();
    setTesting(true);
    setProbeError(null);
    const trimmedUrl = url.trim();
    const trimmedToken = token.trim();
    try {
      const health = await probeBridgeHealth(trimmedUrl, trimmedToken);
      if (health.requiresToken && !health.authorized) {
        setProbeError('Bridge is running, but the pairing token is missing or invalid.');
        setTesting(false);
        return;
      }
      setBridgeConfig({ url: trimmedUrl, token: trimmedToken });
      onConnected();
      onNotify('success', `Connected to local bridge (${health.agents ?? 0} sessions detected)`);
      onClose();
    } catch (err) {
      setProbeError(
        err instanceof Error
          ? `Could not reach ${trimmedUrl || 'local server'}: ${err.message}. Make sure your local bridge is running.`
          : 'Could not reach local bridge.'
      );
    } finally {
      setTesting(false);
    }
  };

  const handleReset = () => {
    const next = resetBridgeConfig();
    setUrl(next.url);
    setToken(next.token);
    setProbeError(null);
    onConnected();
    onNotify('info', 'Reset bridge settings to default');
  };

  return (
    <ModalDialog
      open={open}
      title="Local Bridge Connection"
      subtitle="Zero cloud backend — your browser talks directly to your own machine"
      onClose={onClose}
    >
      <div className="bridge-modal-body">
        {/* Live Status Summary */}
        <div className={`bridge-status-card is-${connectionState}`}>
          <div className="bridge-status-head">
            {connectionState === 'connected' ? (
              <Wifi size={16} />
            ) : connectionState === 'auth_required' ? (
              <ShieldCheck size={16} />
            ) : (
              <WifiOff size={16} />
            )}
            <strong>
              {connectionState === 'connected'
                ? 'Connected to Local Machine'
                : connectionState === 'auth_required'
                  ? 'Pairing Token Required'
                  : connectionState === 'connecting'
                    ? 'Connecting to Local Bridge…'
                    : 'Local Bridge Offline'}
            </strong>
            <span className="pill mini muted-pill">
              {hostedOnline ? 'Remote UI → Local Bridge' : 'Local Runtime'}
            </span>
          </div>
          <p className="bridge-status-desc">
            {connectionState === 'connected'
              ? `All Claude, Codex, and Gemini sessions stay strictly on your machine${
                  bridgeCwd ? ` (${bridgeCwd})` : ''
                }.`
              : 'Start the local Office of Agents server on your computer so this tab can connect over 127.0.0.1.'}
          </p>
        </div>

        {/* Step 1: Local Server Command */}
        <div className="bridge-step-box">
          <div className="bridge-step-head">
            <Terminal size={13} />
            <span>Run locally (Windows / macOS / Linux)</span>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={handleCopyCommand}
            >
              {copiedCmd ? <Check size={12} /> : <Copy size={12} />}
              {copiedCmd ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="bridge-cmd-code">{startCmd}</pre>
          <p className="field-hint">
            Connects directly to your local Office of Agents backend with a one-time pairing token in
            the URL fragment. All session data remains strictly local.
          </p>
        </div>

        {/* Step 2: Bridge URL + Pairing Token Form */}
        <form onSubmit={handleSaveAndTest} className="stack-form">
          <label className="field">
            <span>Bridge URL</span>
            <input
              type="text"
              className="mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={hostedOnline ? DEFAULT_LOCAL_BRIDGE_URL : 'Same origin (leave blank for local)'}
            />
            <span className="field-hint">
              Default: <code>http://127.0.0.1:4310</code> (or your private Tailscale / Cloudflare
              Tunnel URL).
            </span>
          </label>

          <label className="field">
            <span>Pairing Token (optional unless running with --bridge)</span>
            <div className="token-input-row">
              <input
                type={showToken ? 'text' : 'password'}
                className="mono"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Paste the 32-char token printed by npm run bridge"
              />
              <button
                type="button"
                className="icon-btn"
                aria-label={showToken ? 'Hide token' : 'Show token'}
                onClick={() => setShowToken((v) => !v)}
              >
                {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </label>

          {probeError && <div className="bridge-error-banner">{probeError}</div>}

          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={handleReset}>
              <RotateCcw size={13} /> Reset Default
            </button>
            <div className="footer-btn-group">
              <button type="button" className="btn btn-secondary" onClick={onClose}>
                Close
              </button>
              <button type="submit" className="btn btn-primary" disabled={testing}>
                <Link2 size={14} />
                {testing ? 'Testing…' : 'Test & Connect'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </ModalDialog>
  );
};
