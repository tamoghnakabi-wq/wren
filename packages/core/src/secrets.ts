// Secrets an agent asks the user for (task.request_secret): an API key, token or password its commands need,
// typed into a private card instead of the conversation. The value never goes to the model: the task's commands
// get it as an environment variable of the agent's chosen name, and Wren blanks it out of everything the task
// saves (`scrubSecrets`), so a command that prints it doesn't put it in the conversation.

export interface TaskSecret {
  name: string;
  value: string;
}

/** How long a saved secret is kept for its task. */
export const SECRET_TTL_MS = 24 * 3_600_000;
/** The longest value a card takes. */
export const SECRET_MAX_CHARS = 8192;

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/**
 * Names that change how programs start or where they connect (a value there could run code or reroute
 * traffic), or that Wren and the shell set themselves.
 */
const RESERVED =
  /^(PATH|PATHEXT|HOME|HOMEDRIVE|HOMEPATH|USER|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES.*|COMMONPROGRAMFILES.*|PROGRAMDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LOGNAME|SHELL|PWD|OLDPWD|TMPDIR|TMP|TEMP|TERM|LANG|IFS|ENV|FPATH|PS[0-9]|PROMPT_COMMAND|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|HISTFILE|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|NODE_REPL_.*|BUN_.*|DENO_.*|NPM_CONFIG_.*|YARN_.*|PNPM_.*|PYTHON.*|PIP_INDEX_URL|PIP_EXTRA_INDEX_URL|PIP_CONFIG_FILE|UV_INDEX_URL|UV_CONFIG_FILE|PERL5.*|PERLLIB|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|GEM_.*|GOPATH|GOFLAGS|GOENV|GOPROXY|RUSTC|RUSTFLAGS|RUSTC_WRAPPER|CARGO_HOME|CARGO_BUILD_RUSTC_WRAPPER|CC|CXX|C_INCLUDE_PATH|CPLUS_INCLUDE_PATH|LIBRARY_PATH|COMPILER_PATH|MAKEFLAGS|GNUMAKEFLAGS|MAKESHELL|COR_.*|CORECLR_.*|DOTNET_.*|PSMODULEPATH|POWERSHELL_.*|EDITOR|VISUAL|PAGER|MANPAGER|MANOPT|LESSOPEN|LESSCLOSE|LESSKEY.*|RIPGREP_CONFIG_PATH|BROWSER|VIMINIT|EXINIT|LUA_INIT.*|PHPRC|PHP_INI_SCAN_DIR|R_PROFILE.*|R_ENVIRON|PSQLRC|GIT_.*|GH_CONFIG_DIR|GH_PAGER|GH_EDITOR|GH_BROWSER|SSH_.*|GPG_.*|LD_.*|DYLD_.*|BASH_.*|ZDOTDIR|XDG_.*|LC_.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|FTP_PROXY|SSL_CERT_.*|OPENSSL_.*|CURL_CA_BUNDLE|CURL_HOME|WGETRC|NETRC|REQUESTS_CA_BUNDLE|HOSTALIASES|GCONV_PATH|LOCPATH|NLSPATH|AWS_CONFIG_FILE|AWS_SHARED_CREDENTIALS_FILE|AWS_ENDPOINT_URL|GOOGLE_APPLICATION_CREDENTIALS|OPENAI_BASE_URL|OPENAI_API_BASE|XAI_BASE_URL|DOCKER_.*|BUILDX_CONFIG|TESTCONTAINERS_.*|HOMEBREW_.*|KUBECONFIG|MCP_TOOL_TIMEOUT|WREN_.*|CLAUDE_.*|ANTHROPIC_.*|CODEX_.*|GROK_.*|OPENCODE_.*|ELECTRON_.*|TMUX.*|DISPLAY|SUDO_.*)$/;

/** Why a name can't hold a secret, or null when it can. */
export function secretNameProblem(name: string): string | null {
  if (!NAME.test(name)) return 'Name it like an environment variable: capital letters, digits and _, starting with a letter (e.g. STRIPE_API_KEY), at most 64 characters.';
  if (RESERVED.test(name)) return `${name} is a name programs or Wren use for something else. Pick a name of its own (e.g. MY_${name.replace(/^_+/, '')}).`;
  return null;
}

/** Values this short aren't blanked out (they would match ordinary text); the card asks for at least this. */
export const SECRET_MIN_CHARS = 4;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A copy of `data` with every secret's value replaced by `[secret NAME]` inside string values only
 * (never object keys, numbers, booleans or nulls), in one pass ordered longest-first so shorter
 * secrets can't corrupt earlier placeholders or break JSON syntax.
 */
export function scrubSecrets<T>(data: T, secrets: TaskSecret[]): T {
  const usable = secrets.filter((s) => typeof s.value === 'string' && s.value.length >= SECRET_MIN_CHARS);
  if (!usable.length || data === undefined || data === null) return data;
  // Longest first, so a secret that contains another is replaced whole; also catch CRLF/LF copies
  // of multi-line secrets (e.g. PEM keys printed through a PTY or on Windows).
  const byValue = new Map<string, string>();
  for (const s of [...usable].sort((a, b) => b.value.length - a.value.length)) {
    const tag = `[secret ${s.name}]`;
    if (!byValue.has(s.value)) byValue.set(s.value, tag);
    if (s.value.includes('\n')) {
      const crlf = s.value.replace(/\r?\n/g, '\r\n');
      const lf = s.value.replace(/\r\n/g, '\n');
      if (crlf.length >= SECRET_MIN_CHARS && !byValue.has(crlf)) byValue.set(crlf, tag);
      if (lf.length >= SECRET_MIN_CHARS && !byValue.has(lf)) byValue.set(lf, tag);
    }
  }
  const needles = [...byValue.keys()].sort((a, b) => b.length - a.length);
  const re = new RegExp(needles.map(escapeRegExp).join('|'), 'g');
  const scrubString = (v: string) => (re.test(v) ? ((re.lastIndex = 0), v.replace(re, (m) => byValue.get(m)!)) : v);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return scrubString(v);
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((item) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? out : v;
    }
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) {
        const next = walk(val);
        if (next !== val) changed = true;
        out[k] = next;
      }
      return changed ? out : v;
    }
    return v;
  };
  return walk(data) as T;
}

/** The secrets as environment variables for a command, keeping only names a secret may have and values without NUL. */
export function taskSecretEnv(secrets?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets ?? {})) {
    if (!secretNameProblem(name) && typeof value === 'string' && !value.includes('\0')) out[name] = value;
  }
  return out;
}
