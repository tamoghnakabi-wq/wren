'use client';

import Link from 'next/link';
import { AlertCircle, CheckCircle2, Circle, Cpu, Download, ExternalLink, KeyRound, Laptop, Monitor, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { GithubMark as Github } from '@/components/brand';
import { AppLogo } from '@/components/app/app-logo';
import { useState } from 'react';
import { useApp } from '@/components/app/provider';
import { Badge, Button, ButtonLink, Card, cx, Dialog, Input, Label, PageHeader, Skeleton, timeAgo, useConfirm, useToast } from '@/components/ui';
import { api } from '@/lib/client/api';
import { useDesktop, type LocalApp } from '@/lib/client/desktop';
import { useLive } from '@/lib/client/live';
import { isLiveDevice, type Connection, type Device, type ReportedEngineCaps } from '@/lib/client/types';

type Provider = 'openai' | 'anthropic' | 'xai' | 'gateway' | 'github' | 'mcp';
type EngineId = 'claude-code' | 'codex' | 'grok-build' | 'opencode';

function engineCap(d: Device, engine: EngineId): ReportedEngineCaps | undefined {
  const c = d.capabilities;
  if (!c) return undefined;
  return engine === 'claude-code' ? c.claudeCode : engine === 'codex' ? c.codex : engine === 'grok-build' ? c.grokBuild : c.opencode;
}

/** Pick the best device for an engine: ready & signed in first, then installed, then untrusted. */
function bestEngineDevice(devices: Device[], engine: EngineId): { device?: Device; cap?: ReportedEngineCaps; state: 'ready' | 'warn' | 'none' } {
  const withCap = devices.map((device) => ({ device, cap: engineCap(device, engine) })).filter((x): x is { device: Device; cap: ReportedEngineCaps } => !!x.cap?.installed);
  const ready = withCap.find((x) => !x.cap.untrusted && x.cap.loggedIn !== false);
  if (ready) return { ...ready, state: 'ready' };
  const installed = withCap.find((x) => !x.cap.untrusted) ?? withCap[0];
  if (installed) return { ...installed, state: 'warn' };
  return { state: 'none' };
}

function engineDetail(name: string, cap: ReportedEngineCaps, deviceName: string): string {
  const ver = cap.version ? ` ${cap.version}` : '';
  if (cap.untrusted) return `Wren won’t run the copy of ${name} it found on ${deviceName}. It runs only one put there by ${name}’s own installer, where no agent can change it.`;
  if (cap.loggedIn === true) {
    const n = cap.models?.length ?? 0;
    const tag = cap.plan ? ` (${cap.plan})` : n ? ` (${n} model${n === 1 ? '' : 's'})` : '';
    return `Signed in automatically${tag} · ${name}${ver} on ${deviceName}`;
  }
  if (cap.loggedIn === false) return `${name}${ver} on ${deviceName} · not signed in yet`;
  return `${name}${ver} on ${deviceName}`;
}

const KEY_HELP: Record<Provider, { title: string; url?: string; placeholder: string; help: string }> = {
  openai: { title: 'OpenAI API key', url: 'https://platform.openai.com/api-keys', placeholder: 'sk-…', help: 'Billed by OpenAI per token. Used for cloud runs, and on your computer when you prefer API billing.' },
  anthropic: { title: 'Anthropic API key', url: 'https://platform.claude.com/settings/keys', placeholder: 'sk-ant-…', help: 'Billed by Anthropic per token. Works in the cloud and on your computer.' },
  xai: { title: 'xAI API key', url: 'https://console.x.ai', placeholder: 'xai-…', help: 'Billed by xAI per token. Works in the cloud and on your computer.' },
  gateway: { title: 'Vercel AI Gateway key', url: 'https://vercel.com/docs/ai-gateway', placeholder: 'vck_…', help: 'One key for models from many providers, billed by Vercel.' },
  github: { title: 'GitHub token', url: 'https://github.com/settings/personal-access-tokens/new', placeholder: 'github_pat_…', help: 'Use a fine-grained token limited to the repositories agents may touch. Ordinary writes (issues, pull requests, files, merges) ask first unless the agent is autonomous; repository settings, access and security changes always ask.' },
  mcp: { title: 'MCP server', placeholder: 'Optional bearer token', help: 'Connect any remote MCP server (Streamable HTTP) to give agents its tools. Its tools ask first unless the agent is autonomous, whatever the server says about them. With a token, the address must start with https://.' },
};

export default function ConnectionsPage() {
  const { userId, devices } = useApp();
  const d = useDesktop();
  const toast = useToast();
  const conns = useLive<Connection>({ table: 'connections', eq: { user_id: userId }, order: { column: 'created_at', ascending: true }, realtimeFilter: { column: 'user_id', value: userId } });
  const [adding, setAdding] = useState<Provider | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const keys = (p: string) => conns.rows.filter((c) => c.provider === p);
  const anyDevice = (pred: (d: Device) => boolean) => devices.find(pred);

  return (
    <div>
      <PageHeader title="Connections" subtitle="How your agents think, what they can use, and where they can work." />

      <section className="mb-10">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Model access</h2>
          {d?.refreshCapabilities && (
            <Button
              size="sm"
              variant="secondary"
              loading={refreshing}
              onClick={async () => {
                setRefreshing(true);
                try {
                  await d.refreshCapabilities!();
                  toast('Re-scanned installed CLIs and local models.', 'success');
                } catch (e) {
                  toast((e as Error).message || 'Could not re-scan.', 'error');
                } finally {
                  setRefreshing(false);
                }
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden /> Refresh detected accounts
            </Button>
          )}
        </div>
        <p className="mb-4 max-w-2xl text-sm text-muted">
          Wren automatically picks up signed-in AI CLIs and local model servers already running on your computer — no extra login inside Wren. Cloud agents need an API key because no provider currently lets third-party clouds use consumer plans.
        </p>
        {conns.loading ? (
          <div className="grid gap-4 wide:grid-cols-2" aria-busy="true">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-56 rounded-2xl" />
            ))}
          </div>
        ) : (
          <div className="grid gap-4 wide:grid-cols-2">
            {(() => {
              const codex = bestEngineDevice(devices, 'codex');
              const claude = bestEngineDevice(devices, 'claude-code');
              const grok = bestEngineDevice(devices, 'grok-build');
              const opencode = bestEngineDevice(devices, 'opencode');
              const chatgptDev = anyDevice((d) => !!d.capabilities?.chatgpt?.signedIn);
              const localDev = anyDevice((d) => !!d.capabilities?.local?.reachable);
              return (
                <>
                  <ProviderCard
                    name="OpenAI"
                    plans={[
                      {
                        title: 'Codex',
                        logo: 'codex',
                        sub: 'Your existing Codex CLI login, picked up automatically',
                        where: 'Automatic on your computer',
                        state: codex.state,
                        detail: codex.device && codex.cap ? engineDetail('Codex', codex.cap, codex.device.name) : undefined,
                        why: codex.cap?.untrusted,
                        action: <EngineAction engine="codex" install="https://developers.openai.com/codex/cli" installed={!!codex.device} blocked={!!codex.cap?.untrusted} />,
                      },
                      {
                        title: 'ChatGPT plan',
                        sub: 'Plus or Pro, via official Sign in with ChatGPT',
                        where: 'On your computer',
                        state: chatgptDev ? 'ready' : 'none',
                        detail: chatgptDev ? (chatgptDev.capabilities?.chatgpt?.email ? `Signed in as ${chatgptDev.capabilities.chatgpt.email}` : 'Signed in') : undefined,
                        action: <ChatGPTAction />,
                      },
                    ]}
                    keys={keys('openai')}
                    onAdd={() => setAdding('openai')}
                    reload={conns.reload}
                  />
                  <ProviderCard
                    name="Anthropic"
                    plans={[
                      {
                        title: 'Claude Code',
                        logo: 'claude-code',
                        sub: 'Pro or Max, picked up automatically from Claude Code',
                        where: 'Automatic on your computer',
                        state: claude.state,
                        detail: claude.device && claude.cap ? engineDetail('Claude Code', claude.cap, claude.device.name) : undefined,
                        why: claude.cap?.untrusted,
                        action: <EngineAction engine="claude-code" install="https://code.claude.com/docs/en/setup" installed={!!claude.device} blocked={!!claude.cap?.untrusted} />,
                      },
                    ]}
                    keys={keys('anthropic')}
                    onAdd={() => setAdding('anthropic')}
                    reload={conns.reload}
                  />
                  <ProviderCard
                    name="xAI"
                    plans={[
                      {
                        title: 'Grok Build',
                        logo: 'grok-build',
                        sub: 'SuperGrok or X Premium, picked up automatically from Grok Build',
                        where: 'Automatic on your computer',
                        state: grok.state,
                        detail: grok.device && grok.cap ? engineDetail('Grok Build', grok.cap, grok.device.name) : undefined,
                        why: grok.cap?.untrusted,
                        action: <EngineAction engine="grok-build" install="https://docs.x.ai/build/overview" installed={!!grok.device} blocked={!!grok.cap?.untrusted} />,
                      },
                    ]}
                    keys={keys('xai')}
                    onAdd={() => setAdding('xai')}
                    reload={conns.reload}
                  />
                  <ProviderCard
                    name="More models"
                    plans={[
                      {
                        title: 'OpenCode',
                        logo: 'opencode',
                        sub: 'Your existing OpenCode providers & models, picked up automatically',
                        where: 'Automatic on your computer',
                        state: opencode.state,
                        detail: opencode.device && opencode.cap ? engineDetail('OpenCode', opencode.cap, opencode.device.name) : undefined,
                        why: opencode.cap?.untrusted,
                        action: <EngineAction engine="opencode" install="https://opencode.ai/docs" installed={!!opencode.device} blocked={!!opencode.cap?.untrusted} />,
                      },
                      {
                        title: 'Local models',
                        sub: 'LM Studio, Ollama or any OpenAI-compatible server',
                        where: 'On your computer',
                        state: localDev ? 'ready' : 'none',
                        detail: localDev
                          ? `${localDev.capabilities?.local?.name ? `${localDev.capabilities.local.name} · ` : ''}${localDev.capabilities?.local?.models?.length ?? 0} models at ${localDev.capabilities?.local?.baseUrl}`
                          : undefined,
                        action: d ? (
                          <Link href="/app/settings#local-model" className="text-[12.5px] text-muted underline underline-offset-2 hover:text-text">
                            Configure server URL in Settings
                          </Link>
                        ) : null,
                      },
                    ]}
                    keys={keys('gateway')}
                    keyLabel="Vercel AI Gateway"
                    onAdd={() => setAdding('gateway')}
                    reload={conns.reload}
                  />
                </>
              );
            })()}
          </div>
        )}
        <p className="mt-4 text-[12.5px] text-faint">
          Why not log in to ChatGPT, Claude or Grok directly in the cloud? Anthropic forbids third-party apps from using Claude subscription logins, OpenAI allows plan usage only from open-source apps running on your machine (hosted apps need partner approval), and xAI hasn’t published a third-party sign-in. Wren follows these rules rather than scraping sessions.
        </p>
      </section>

      <section className="mb-10">
        <h2 className="mb-4 text-lg font-semibold">Tools & services</h2>
        <div className="grid gap-4 wide:grid-cols-2">
          <ServiceCard icon={<Github className="h-5 w-5" />} title="GitHub" body="Repos, issues and pull requests through the GitHub API, plus git with your token on the agent’s computer." items={keys('github')} onAdd={() => setAdding('github')} reload={conns.reload} />
          <ServiceCard icon={<Plug className="h-5 w-5" />} title="MCP servers" body="Plug in Notion, Linear, your own APIs — any remote MCP server — and enable it per agent." items={keys('mcp')} onAdd={() => setAdding('mcp')} reload={conns.reload} multi />
        </div>
      </section>

      <section id="devices">
        <h2 className="mb-1 text-lg font-semibold">Your computers</h2>
        <p className="mb-4 text-sm text-muted">Agents can work on linked computers with the permissions you set there. Approvals can come from your phone.</p>
        <Devices />
      </section>

      {adding && <AddConnectionDialog provider={adding} onClose={() => setAdding(null)} onDone={conns.reload} />}
    </div>
  );
}

interface PlanRow {
  title: string;
  logo?: LocalApp;
  sub: string;
  where: string;
  state: 'ready' | 'warn' | 'none';
  detail?: string;
  /** Why it’s blocked, in full (with where the program is). */
  why?: string;
  action: React.ReactNode;
}

function ProviderCard({ name, plans, keys, keyLabel, onAdd, reload }: { name: string; plans: PlanRow[]; keys: Connection[]; keyLabel?: string; onAdd: () => void; reload: () => void }) {
  return (
    <Card className="p-5">
      <h3 className="mb-3 font-semibold">{name}</h3>
      <div className="space-y-3">
        {plans.map((plan) => (
          <div key={plan.title} className="flex items-start gap-3 rounded-xl border border-border p-3">
            {plan.state === 'ready' ? (
              <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" />
            ) : plan.state === 'warn' ? (
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            ) : (
              <Circle className="mt-0.5 h-5 w-5 shrink-0 text-faint" />
            )}
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                {plan.logo && <AppLogo app={plan.logo} className="h-4 w-4 shrink-0 text-text" />}
                {plan.title} <Badge tone="brand">{plan.where}</Badge>
              </p>
              <p className={cx('text-[12.5px]', plan.state === 'warn' ? 'text-warning' : 'text-muted')}>{plan.detail ?? plan.sub}</p>
              {plan.why && (
                <details className="mt-1 text-[12.5px] text-muted">
                  <summary className="cursor-pointer select-none hover:text-text">What Wren found</summary>
                  <p className="mt-1 break-words">{plan.why}.</p>
                </details>
              )}
              {plan.action && <div className="mt-2">{plan.action}</div>}
            </div>
          </div>
        ))}
        <div className="flex items-start gap-3 rounded-xl border border-border p-3">
          {keys.length ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" /> : <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-faint" />}
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{keyLabel ?? 'API key'} <span className="font-normal text-faint">· cloud & computer</span></p>
            {keys.map((k) => (
              <KeyRow key={k.id} c={k} reload={reload} />
            ))}
            {!keys.length && <p className="text-[12.5px] text-muted">Pay-as-you-go with the provider.</p>}
            <Button size="sm" variant="secondary" className="mt-2" onClick={onAdd}>
              <Plus className="h-3.5 w-3.5" /> {keys.length ? 'Add another' : 'Add key'}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}

function KeyRow({ c, reload, service }: { c: Connection; reload: () => void; service?: boolean }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-1 flex items-center gap-2 text-[12.5px]">
      <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', c.status === 'active' ? 'bg-success' : 'bg-danger')} aria-hidden />
      <span className="sr-only">{c.status === 'active' ? 'Working:' : 'Not working:'}</span>
      <span className="truncate">{c.label}</span>
      <span className="font-mono text-faint">{c.secret_hint}</span>
      {c.status === 'error' && <span className="truncate text-danger">{c.last_error}</span>}
      <span className="flex-1" />
      <button
        type="button"
        disabled={busy}
        className="rounded p-1 text-faint transition-colors hover:text-text disabled:opacity-50"
        title="Test"
        aria-label={`Test ${c.label}`}
        onClick={async () => {
          if (busy) return;
          setBusy(true);
          try {
            const r = await api<{ ok: boolean; error?: string; tools?: number }>(`/api/connections/${c.id}`, { body: {} }).catch((e) => ({ ok: false, error: (e as Error).message }));
            toast(r.ok ? ('tools' in r && r.tools !== undefined ? `Connection works. It has ${r.tools} tool${r.tools === 1 ? '' : 's'}.` : 'Connection works.') : `Failed: ${r.error}`, r.ok ? 'success' : 'error');
            reload();
          } finally {
            setBusy(false);
          }
        }}
      >
        <RefreshCw className={cx('h-3.5 w-3.5', busy && 'animate-spin')} />
      </button>
      <button
        type="button"
        disabled={busy}
        className="rounded p-1 text-faint transition-colors hover:text-danger disabled:opacity-50"
        aria-label={`Remove ${c.label}`}
        onClick={async () => {
          if (busy) return;
          const ok = await confirm({
            title: `Remove ${c.label}?`,
            body: service ? 'Agents using this integration will lose access to it until you connect it again.' : 'Agents using it stop working until you add another way to reach that model.',
            confirmLabel: 'Remove',
            danger: true,
          });
          if (!ok) return;
          setBusy(true);
          try {
            await api(`/api/connections/${c.id}`, { method: 'DELETE' });
            toast(`${c.label} removed`, 'success');
          } catch (e) {
            toast((e as Error).message, 'error');
          } finally {
            setBusy(false);
            reload();
          }
        }}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function ServiceCard({ icon, title, body, items, onAdd, reload, multi }: { icon: React.ReactNode; title: string; body: string; items: Connection[]; onAdd: () => void; reload: () => void; multi?: boolean }) {
  return (
    <Card className="p-5">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-bg-subtle">{icon}</span>
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">{title}</h3>
          <p className="text-[13px] text-muted">{body}</p>
          <div className="mt-2">
            {items.map((c) => (
              <KeyRow key={c.id} c={c} reload={reload} service />
            ))}
          </div>
          {(multi || !items.length) && (
            <Button size="sm" variant="secondary" className="mt-3" onClick={onAdd}>
              <Plus className="h-3.5 w-3.5" /> Connect
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}

function ChatGPTAction() {
  const d = useDesktop();
  const { desktop: status } = useApp();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!d) return <p className="text-[12.5px] text-muted">Open the Wren desktop app → Settings → Model access → <b>Continue with ChatGPT</b>.</p>;
  if (status?.chatgpt.signedIn)
    return (
      <Button
        size="sm"
        variant="ghost"
        onClick={async () => {
          try {
            await d.chatgptSignOut();
          } catch (e) {
            toast((e as Error).message || 'Could not sign out', 'error');
          }
        }}
      >
        Sign out of ChatGPT
      </Button>
    );
  return (
    <Button
      size="sm"
      loading={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await d.chatgptSignIn();
          if (r.ok) toast(r.planUsage ? 'You’re using your ChatGPT plan in Wren.' : 'Signed in, but ChatGPT plan usage wasn’t granted.', r.planUsage ? 'success' : 'error');
          else toast(r.error ?? 'Sign-in failed', 'error');
        } catch (e) {
          toast((e as Error).message || 'Sign-in failed', 'error');
        } finally {
          setBusy(false);
        }
      }}
    >
      Continue with ChatGPT
    </Button>
  );
}

function EngineAction({ engine, install, installed, blocked }: { engine: EngineId; install: string; /** Already on one of the user's computers. */ installed?: boolean; /** …but not a copy Wren runs. */ blocked?: boolean }) {
  const d = useDesktop();
  const { desktop: status } = useApp();
  const toast = useToast();
  if (!d)
    return (
      <a href={install} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[12.5px] text-muted underline">
        {blocked ? 'How to reinstall it' : installed ? 'Install it on another computer' : 'Install it on your computer'} <ExternalLink className="h-3 w-3" />
      </a>
    );
  const s = engine === 'claude-code' ? status?.engines.claudeCode : engine === 'codex' ? status?.engines.codex : engine === 'grok-build' ? status?.engines.grokBuild : status?.engines.opencode;
  if (!s?.installed)
    return (
      <Button size="sm" variant="secondary" onClick={() => d.openExternal(install)}>
        How to install
      </Button>
    );
  if (s.untrusted)
    return (
      <Button size="sm" variant="secondary" onClick={() => d.openExternal(install)}>
        How to reinstall it
      </Button>
    );
  return (
    <Button
      size="sm"
      variant={s.loggedIn ? 'ghost' : 'secondary'}
      onClick={async () => {
        const res = await d.openEngineLogin(engine).catch((e: Error) => ({ error: e.message }));
        if (res && 'error' in res && res.error) toast(res.error, 'error');
      }}
    >
      {s.loggedIn ? 'Switch account' : 'Sign in (opens Terminal)'}
    </Button>
  );
}

function Devices() {
  const confirm = useConfirm();
  const { devices } = useApp();
  const d = useDesktop();
  const toast = useToast();
  return (
    <div className="space-y-3">
      {devices.map((dev) => {
        const online = isLiveDevice(dev);
        const caps = dev.capabilities ?? {};
        return (
          <Card key={dev.id} className="flex items-start gap-3 p-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-bg-subtle">{dev.platform === 'darwin' ? <Laptop className="h-5 w-5" aria-hidden /> : <Monitor className="h-5 w-5" aria-hidden />}</span>
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="min-w-0 truncate font-medium">{dev.name}</span>
                <span className="inline-flex items-center gap-1.5 text-[12px] text-faint">
                  <span className={cx('h-2 w-2 rounded-full', online ? 'bg-success' : 'bg-border-strong')} aria-hidden />
                  {online ? 'Online' : `Last seen ${timeAgo(dev.last_seen_at)}`}
                </span>
              </p>
              <p className="text-[12.5px] text-muted">
                {dev.platform === 'darwin' ? 'macOS' : dev.platform === 'win32' ? 'Windows' : dev.platform} · Wren {dev.app_version ?? '?'}
                {dev.policy?.folders?.length ? ` · ${dev.policy.folders.length} allowed folder${dev.policy.folders.length > 1 ? 's' : ''}` : ''}
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {caps.chatgpt?.signedIn && <Badge tone="success">ChatGPT plan</Badge>}
                {caps.claudeCode?.installed && !caps.claudeCode.untrusted && <Badge tone={caps.claudeCode.loggedIn === false ? 'warning' : 'success'}>Claude Code</Badge>}
                {caps.codex?.installed && !caps.codex.untrusted && <Badge tone={caps.codex.loggedIn === false ? 'warning' : 'success'}>Codex</Badge>}
                {caps.grokBuild?.installed && !caps.grokBuild.untrusted && <Badge tone={caps.grokBuild.loggedIn === false ? 'warning' : 'success'}>Grok Build</Badge>}
                {caps.opencode?.installed && !caps.opencode.untrusted && <Badge tone={caps.opencode.loggedIn === false ? 'warning' : 'success'}>OpenCode</Badge>}
                {caps.local?.reachable && (
                  <Badge tone="success">
                    <Cpu className="h-3 w-3" /> {caps.local.name ?? 'Local models'}
                  </Badge>
                )}
              </div>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="text-danger"
              onClick={async () => {
                const ok = await confirm({ title: `Unlink ${dev.name}?`, body: 'It stops receiving tasks right away. You can link it again from the Wren app on that computer.', confirmLabel: 'Unlink', danger: true });
                if (!ok) return;
                try {
                  await api(`/api/devices/${dev.id}`, { method: 'DELETE' });
                  toast(`${dev.name} unlinked`, 'success');
                } catch (e) {
                  toast((e as Error).message, 'error');
                }
              }}
            >
              Unlink
            </Button>
          </Card>
        );
      })}
      <Card className="flex flex-wrap items-center gap-3 border-dashed p-4">
        <Download className="h-5 w-5 text-muted" />
        <p className="flex-1 text-sm text-muted">{d ? 'This computer is running Wren. Manage its permissions in Settings.' : 'Install Wren for macOS or Windows, sign in, and it links automatically.'}</p>
        {!d && (
          <ButtonLink href="/download" size="sm" variant="secondary">
            Download
          </ButtonLink>
        )}
      </Card>
    </div>
  );
}

function AddConnectionDialog({ provider, onClose, onDone }: { provider: Provider; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const help = KEY_HELP[provider];
  const [secret, setSecret] = useState('');
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/api/connections', { body: { provider, secret, label: label || undefined, config: provider === 'mcp' ? { url } : undefined } });
      toast('Connected', 'success');
      onDone();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title={`Connect ${help.title}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={save} loading={busy} disabled={provider === 'mcp' ? !url : !secret}>
            Verify & connect
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-muted">{help.help}</p>
        {provider === 'mcp' && (
          <div>
            <Label htmlFor="mcp-url">Server URL</Label>
            <Input id="mcp-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" />
          </div>
        )}
        <div>
          <Label htmlFor="conn-secret">{provider === 'mcp' ? 'Bearer token (optional)' : 'Key'}</Label>
          <Input id="conn-secret" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={help.placeholder} />
          {help.url && (
            <a href={help.url} target="_blank" rel="noreferrer" className="mt-1.5 inline-flex items-center gap-1 text-[12.5px] text-muted underline">
              Get one here <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
        <div>
          <Label htmlFor="conn-label">Label (optional)</Label>
          <Input id="conn-label" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} />
        </div>
        <p className="text-[12.5px] text-faint">
          {provider === 'github'
            ? 'The token is verified and encrypted (AES-256-GCM). Wren uses it for GitHub API calls and gives it to git/gh on the agent’s cloud computer while a task with GitHub enabled runs — so keep it fine-grained.'
            : 'Keys are verified, then encrypted (AES-256-GCM) and only used by Wren’s servers to call the provider for your agents. They never enter an agent’s computer.'}
        </p>
        {error && <p role="alert" className="rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}
