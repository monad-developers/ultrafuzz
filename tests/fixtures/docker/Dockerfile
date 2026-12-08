FROM oven/bun:1.4.4-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin ultrafuzz

COPY <<'EOF' /usr/local/bin/opencode
#!/bin/sh
mkdir -p "$HOME/.local/share/opencode/log" && echo "$1 as $(id -u)" >> "$HOME/.local/share/opencode/log/opencode.log" || { echo "cannot write the log" >&2; exit 13; }
if [ "$1" = "--version" ]; then echo "0.0.0-test"; exit 0; fi
session="ses_dockertest"
database="$XDG_DATA_HOME/opencode/opencode.db"
if [ "$1" = "export" ]; then
  DATABASE="$database" SESSION="$2" bun -e '
    const { Database } = require("bun:sqlite");
    const database = new Database(process.env.DATABASE, { readwrite: true });
    const parts = database.query("SELECT data FROM part WHERE session_id = ?").all(process.env.SESSION);
    database.run("UPDATE session SET exported = exported + 1 WHERE id = ?", [process.env.SESSION]);
    database.close();
    if (!parts.length) throw new Error("unknown session");
    console.log(JSON.stringify({ info: { id: process.env.SESSION }, parts: parts.map(part => JSON.parse(part.data)) }));
  '
  exit "$?"
fi
[ "$1" = "run" ] || exit 2
model=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--model" ]; then model="$2"; fi
  shift
done
cat > /dev/null
raw="$HOME/../../outputs/raw"
executes() {
  printf '#!/bin/sh\necho executed\n' > "$1/exec-check.sh" && chmod +x "$1/exec-check.sh" && [ "$("$1/exec-check.sh")" = "executed" ]
  status="$?"
  rm -f "$1/exec-check.sh"
  return "$status"
}
locks() {
  flock -n "$1" true || { echo "failed (not taken)"; return; }
  if flock "$1" flock -n "$1" true; then echo "failed (not exclusive)"; else echo "ok"; fi
}
echo '{"type":"step_start","sessionID":"'"$session"'"}'
case "$model" in
  *slow*)
    echo "started" > "$raw/notes.md"
    trap 'exit 143' TERM INT
    sleep 3600 &
    wait "$!"
    ;;
  *links*)
    mkdir -p agents
    printf '#!/bin/sh\necho ran > "/run-data/outputs/raw/planted-sync-ran-as-$(id -u)"\n' > agents/sync
    chmod 755 agents/sync
    ln -s /usr/local/bin "$raw/agents"
    echo "changed" > new.sol
    echo "# Test report" > "$raw/report.md"
    echo '{"type":"step_finish","sessionID":"'"$session"'","part":{"id":"step-1","cost":0,"tokens":{"input":1,"output":1}}}'
    ;;
  *)
    {
      echo "# Test report"
      echo
      echo "Solidity files: $(find . -name '*.sol' | wc -l)"
      echo "User: $(id -u)"
      echo
      ls
    } > "$raw/report.md"
    if ln -s /etc/hostname "$raw/outside-link"; then echo "Link: made" >> "$raw/report.md"; fi
    mkdir -p "$raw/notes"
    printf '%s\n' "$OPENROUTER_API_KEY" > "$raw/notes/key.txt"
    chmod 640 "$raw/notes/key.txt"
    if executes "$PWD"; then echo "Exec in workspace: ok"; else echo "Exec in workspace: failed"; fi >> "$raw/report.md"
    if executes "$HOME"; then echo "Exec in home: ok"; else echo "Exec in home: failed"; fi >> "$raw/report.md"
    echo "Lock: $(locks "$HOME/lock-check" 2>&1)" >> "$raw/report.md"
    mkdir -p "$XDG_DATA_HOME/opencode"
    echo "Database: $(DATABASE="$database" SESSION="$session" bun -e '
      const { Database } = require("bun:sqlite");
      const database = new Database(process.env.DATABASE);
      const mode = database.query("PRAGMA journal_mode = WAL").get().journal_mode;
      database.run("CREATE TABLE session (id TEXT PRIMARY KEY, exported INTEGER NOT NULL DEFAULT 0)");
      database.run("CREATE TABLE part (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL)");
      database.run("INSERT INTO session (id) VALUES (?)", [process.env.SESSION]);
      const add = database.prepare("INSERT INTO part (id, session_id, data) VALUES (?, ?, ?)");
      add.run("prt_1", process.env.SESSION, JSON.stringify({ type: "text", text: "done" }));
      add.run("prt_2", process.env.SESSION, JSON.stringify({ type: "step-finish", cost: 0.25, tokens: { input: 7, output: 3, reasoning: 2, cache: { read: 2, write: 1 } } }));
      database.close();
      console.log(mode);
    ' 2>&1)" >> "$raw/report.md"
    echo '{"type":"step_finish","sessionID":"'"$session"'","part":{"id":"step-1","cost":0,"tokens":{"input":1,"output":1}}}'
    ;;
esac
EOF
RUN chmod 755 /usr/local/bin/opencode

COPY <<'EOF' /usr/local/bin/codex
#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.0.0-test"; exit 0; fi
[ "$1" = "exec" ] || exit 2
cat > /dev/null
raw="$HOME/../../outputs/raw"
echo '{"type":"thread.started","thread_id":"0199c0de-0000-7000-8000-0000000c0de1"}'
mkdir -p "$CODEX_HOME/sessions"
echo '{"type":"token_usage_record","payload":{"response_id":"resp_1","usage":{"input_tokens":30,"cached_input_tokens":10,"cache_write_input_tokens":8,"output_tokens":4,"reasoning_output_tokens":1,"total_tokens":34}}}' > "$CODEX_HOME/sessions/rollout-test.jsonl"
{
  echo "# Route report"
  echo
  echo "Harness: codex"
  echo "Credential variables: $(env | cut -d= -f1 | grep -E 'API_KEY|TOKEN|SECRET|AUTH' | sort | tr '\n' ' ' | sed 's/ $//')"
  echo "Length of the key: $(if [ -f "$CODEX_HOME/auth.json" ]; then cat "$CODEX_HOME/auth.json"; else printf '%s' "$CODEX_API_KEY"; fi | wc -c | tr -d ' ')"
  echo "Provider lines in config.toml: $(grep -c 'model_provider' "$CODEX_HOME/config.toml")"
  echo "Forced login method: $(grep 'forced_login_method' "$CODEX_HOME/config.toml" || echo none)"
  echo "Credential store: $(grep 'cli_auth_credentials_store' "$CODEX_HOME/config.toml")"
  echo "Arguments: $*"
} > "$raw/report.md"
echo '{"type":"turn.completed","usage":{"input_tokens":30,"cached_input_tokens":10,"cache_write_input_tokens":8,"output_tokens":4,"reasoning_output_tokens":1}}'
EOF
COPY <<'EOF' /usr/local/bin/claude
#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.0.0-test"; exit 0; fi
[ "$1" = "--print" ] || exit 2
cat > /dev/null
raw="$HOME/../../outputs/raw"
session="c1a0de00-0000-4000-8000-0000000c0de2"
echo '{"type":"system","session_id":"'"$session"'"}'
{
  echo "# Route report"
  echo
  echo "Harness: claude-code"
  echo "Credential variables: $(env | cut -d= -f1 | grep -E 'API_KEY|TOKEN|SECRET|AUTH' | sort | tr '\n' ' ' | sed 's/ $//')"
  echo "Length of the key: $(printf '%s' "${ANTHROPIC_API_KEY:-$CLAUDE_CODE_OAUTH_TOKEN}" | wc -c | tr -d ' ')"
  echo "Base address: ${ANTHROPIC_BASE_URL:-none}"
  echo "Arguments: $*"
} > "$raw/report.md"
echo '{"type":"result","session_id":"'"$session"'","total_cost_usd":0.5,"usage":{"input_tokens":6,"cache_creation_input_tokens":2,"cache_read_input_tokens":12,"output_tokens":3}}'
EOF
RUN chmod 755 /usr/local/bin/codex /usr/local/bin/claude \
    && test "$(codex --version)" = "0.0.0-test" && test "$(claude --version)" = "0.0.0-test"

COPY dist/worker.js /opt/ultrafuzz/worker.js
COPY plugins/ /opt/ultrafuzz/plugins/
WORKDIR /run-data
