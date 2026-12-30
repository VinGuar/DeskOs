/**
 * Lines for the owner's shell profile that keep every command by themselves
 * (M5-T01 part 3b). Printed, never installed: DeskOS edits no profile. After a
 * command they start `terminal-main.ts record` in the background, in the
 * folder the shell is in, with the text on its input. What the owner's own
 * prompt sees stays as it was.
 * Design: DECISIONS.md "Lines for shell profiles (M5-T01, part 3b-2)".
 */

export const SHELLS = ["bash", "zsh", "fish", "powershell"] as const;
export type Shell = (typeof SHELLS)[number];

export interface Recording {
  /** Full path of node. */
  node: string;
  /** Full path of terminal-main.ts. */
  main: string;
}

const FLAGS = ["--experimental-strip-types", "--no-warnings"];

export function shellLines(shell: Shell, recording: Recording): string {
  return [
    "# DeskOS terminal history: start. Take these lines out to stop it.",
    WRITERS[shell](recording).trim(),
    "# DeskOS terminal history: end",
    "",
  ].join("\n");
}

const WRITERS: Record<Shell, (recording: Recording) => string> = {
  bash,
  zsh,
  fish,
  powershell,
};

const words = ({ node, main }: Recording, quote: (text: string) => string) =>
  [quote(node), ...FLAGS, quote(main), "record"].join(" ");

const posixQuoted = (text: string) => `'${text.replaceAll("'", String.raw`'\''`)}'`;

/**
 * Works from bash 3.2 (macOS) on. The history is the only place that has the
 * line as typed; what bash leaves out of it is not kept. It is looked at again
 * right before the prompt, because the owner's own prompt command may load
 * what other terminals ran.
 */
function bash(recording: Recording): string {
  return String.raw`
_deskos_look() {
  _deskos_text=$(HISTTIMEFORMAT='' builtin history 1 2>/dev/null)
  _deskos_text=${"$"}{_deskos_text#"${"$"}{_deskos_text%%[0-9]*}"}
  _deskos_number=${"$"}{_deskos_text%%[!0-9]*}
  _deskos_text=${"$"}{_deskos_text#"$_deskos_number"}
  _deskos_number=${"$"}{_deskos_number:-0}
}
_deskos_ran() {
  local code=$? seen=${"$"}{_deskos_number:-} text=${"$"}{_deskos_text:-}
  if [ -n "$seen" ]; then
    _deskos_look
    if [ "$_deskos_number" -gt "$seen" ] ||
      { [ "$_deskos_number" -eq "$seen" ] && [ "$_deskos_text" != "$text" ]; }; then
      ( builtin printf '%s\n' "${"$"}{_deskos_text:2}" |
        ${words(recording, posixQuoted)} --exit "$code" >/dev/null 2>&1 & )
    fi
  fi
  return "$code"
}
case "${"$"}{PROMPT_COMMAND[*]:-}" in
  *_deskos_ran*) ;;
  *)
    PROMPT_COMMAND="_deskos_ran
${"$"}{PROMPT_COMMAND:-}"
    # Only from bash 5.1 on are all parts of a list run.
    if [[ $(declare -p PROMPT_COMMAND) == "declare -a"* ]] &&
      ((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1] >= 501)); then
      PROMPT_COMMAND+=(_deskos_look)
    else
      PROMPT_COMMAND="$PROMPT_COMMAND
_deskos_look"
    fi ;;
esac`;
}

function zsh(recording: Recording): string {
  return `
_deskos_line=''
_deskos_typed() {
  _deskos_line=$1
}
_deskos_ran() {
  local code=$? line=$_deskos_line
  _deskos_line=''
  if [[ -n $line ]]; then
    ( builtin print -rn -- "$line" |
      ${words(recording, posixQuoted)} --exit "$code" >/dev/null 2>&1 & )
  fi
  return $code
}
autoload -Uz add-zsh-hook
add-zsh-hook preexec _deskos_typed
add-zsh-hook precmd _deskos_ran`;
}

const fishQuoted = (text: string) => `'${text.replace(/[\\']/g, String.raw`\$&`)}'`;

/**
 * The recorder must outlive the shell: closing the terminal hangs up every
 * process in fish's own group. fish gives a job its own group in an event
 * handler only under full job control, and only when the job starts with a
 * program, not with a builtin such as `printf`. So `sh` starts it. The text
 * goes over in the environment, because arguments can be read by other users.
 * Only fish has the event for `exit` too: left out, as in the other shells.
 */
function fish(recording: Recording): string {
  return String.raw`
function _deskos_ran --on-event fish_postexec
  set -l code $status
  string match -qr '^\s*exit(\s+\d+)?\s*$' -- $argv[1]; and return
  set -l mode full
  status is-interactive-job-control; and set mode interactive
  status is-no-job-control; and set mode none
  set -lx _deskos_text $argv[1]
  status job-control full
  sh -c 'printf "%s\n" "$_deskos_text" | "$@"' sh ${words(recording, fishQuoted)} --exit $code >/dev/null 2>&1 &
  disown 2>/dev/null
  status job-control $mode
end`;
}

/**
 * Written in plain ASCII: Windows PowerShell reads a profile in the system's
 * own code page. It also takes curly quotes for quotes.
 */
const powershellQuoted = (text: string) =>
  `('${text
    .replaceAll("'", "''")
    .replace(/[^\x20-\x7e]/g, (c) => `'+[char]${c.charCodeAt(0)}+'`)}')`;

/**
 * Windows PowerShell 5.1 and PowerShell 7. `$?` and `$LASTEXITCODE` are given
 * back for the owner's prompt. The text goes over as UTF-8 bytes: a pipe would
 * write ASCII there. A cmdlet that failed has no exit code.
 */
function powershell(recording: Recording): string {
  const args = [...FLAGS, `"${recording.main.replaceAll('"', String.raw`\"`)}"`, "record"];
  return `
function global:__deskos_ran($ok) {
  Set-StrictMode -Off
  try {
    $last = Get-History -Count 1
    $seen = $global:__deskos_seen
    $global:__deskos_seen = [long]$last.Id
    if ($null -eq $seen -or [long]$last.Id -le $seen) { return }
    if ($PWD.Provider.Name -ne 'FileSystem') { return }
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = ${powershellQuoted(recording.node)}
    $start.Arguments = ${powershellQuoted(args.join(" "))}
    if ($ok) { $start.Arguments += ' --exit 0' }
    elseif ($global:LASTEXITCODE) { $start.Arguments += " --exit $global:LASTEXITCODE" }
    $start.WorkingDirectory = $PWD.ProviderPath
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::Start($start)
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($last.CommandLine)
    $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $process.StandardInput.BaseStream.Close()
  } catch { }
}
if ("$function:prompt" -notlike '*__deskos_ran*') {
  $global:__deskos_seen = $null
  $global:__deskos_prompt = $function:prompt
  function global:prompt {
    $ok = $?
    __deskos_ran $ok
    if ($ok) { $null = 1 } else { Write-Error '' -ErrorAction Ignore }
    & $global:__deskos_prompt
  }
}`;
}
