/**
 * How a shell runs a command first and then is an ordinary terminal (`terminal-command`).
 *
 * It is the person's own shell from the start: its first prompt runs the command, as if it was typed there, with its own job
 * control. So its files run once, and what the command changed is there afterwards. Bash and zsh have no option for that, so a
 * small program starts them with a file of ours that they read first. Nothing of the command stands in the arguments of a
 * program as it reads, since a command may look for programs by their arguments.
 */
import { TERMINAL_COMMAND_MARK } from "./terminal-command";

/** Ctrl+Z, for a shell that nothing outside can signal: it suspends the program in front, and so the shell hears it. */
export const TERMINAL_COMMAND_STOP_KEY = "\x1a";
/** Tells the shell to run no further line. It means nothing to a shell, and a program that took its place ends with it. */
export const TERMINAL_COMMAND_STOP_SIGNAL = "SIGUSR2";
export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Which of them a shell is, or null for one that can't start with a command. */
export function commandShell(shell: string): "bash" | "zsh" | "fish" | null {
  return /^(bash|zsh|fish)[-.\d]*$/.exec(shell.split("/").pop()!.replace(/^-/, ""))?.[1] as "bash" | "zsh" | "fish" | undefined ?? null;
}

const bytes = (text: string) => [...new TextEncoder().encode(text)].map(byte => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
/** A word that says `text` to bash and zsh, and to nobody else. */
const hidden = (text: string) => `$'${bytes(text)}'`;
/** The same for fish, which says other characters by their number. */
const fishHidden = (text: string) => [...text].map(letter => letter < "\x80" ? bytes(letter) : `\\U${letter.codePointAt(0)!.toString(16).padStart(8, "0")}`).join("");

/**
 * Ends every program in the terminal of the shell that runs it, wherever a program was started from: asked first, and forced
 * after a second. Linux has /proc and not always ps, macOS only ps. Fails where neither can be seen. It never touches a
 * program outside this terminal, nor the one that leads it.
 */
const END_PROGRAMS = `
trap '' INT TERM TSTP
PATH=/usr/bin:/bin told=' ' turn=0 last=10
programs() {
  ids=''
  if [ -r /proc/$$/stat ]; then
    for at in /proc/$$ /proc/[0-9]*; do
      { read -r line < "$at/stat"; } 2>/dev/null || continue
      set -- \${line##*) }
      [ "$at" = /proc/$$ ] && { here=$4; continue; }
      [ "$4" = "$here" ] && [ "$1" != Z ] && [ "$2" != $$ ] || continue
      case \${at#/proc/} in $PPID|"$here") ;; *) ids="$ids \${at#/proc/}";; esac
    done
  else
    here=$(ps -o tty= -p $$) && list=$(ps -A -o pid= -o ppid= -o stat= -o tty=) || return
    set -- $here
    # Without a terminal, "?" would stand for every program that has none.
    case $1 in *[0-9]) here=$1;; *) return 1;; esac
    last=7 own=" $$ $PPID "
    while read -r id from state at; do
      [ "$at" = "$here" ] || continue
      case "$state $own" in Z*|*" $id "*) continue;; esac
      [ "$from" = $$ ] && own="$own$id " && continue
      [ "$from" != $PPID ] && case "$own" in *" $from "*) continue;; esac
      ids="$ids $id"
    done <<END
$list
END
  fi
  return 0
}
while programs || exit 1; [ "$ids" ]; do
  turn=$((turn + 1))
  for id in $ids; do
    if [ $turn -gt $last ]; then kill -KILL $id
    else case "$told" in *" $id "*) ;; *) told="$told$id "; kill -TERM $id; kill -CONT $id;; esac; fi
  done 2>/dev/null
  sleep 0.1
done`;

/** A command may have sent its own output somewhere else. */
const TERMINAL = "[ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exec <>/dev/tty >&0 2>&0";

/** Said last, whoever ends the command. Nothing of ours shows up in what \`set -x\` says. */
const QUIET = (first: string) => `{ ${first}; builtin set +xv; } 2>/dev/null`;

/** For bash and zsh. `letGo`: what else the shell takes back at the end. `again`: the shell that follows one that the command
 * left. */
const around = (mark: (what: string) => string, letGo: string, again: string) => `
__zeros_flags=$-
__zeros_end() {
  # Whoever stops it may still send the signal, which would end a shell that has no word for it.
  { builtin set +euxv; builtin trap : USR2; builtin trap - EXIT; ${letGo}; } 2>/dev/null
  if [ "\${__zeros_stop-}" ]; then
    __zeros_code=130
    # A program that doesn't end keeps the end from being said, and is then ended with this shell.
    { /bin/sh -c ${shellQuote(END_PROGRAMS)} || { for __zeros_job in $(builtin jobs -p); do builtin kill -TERM -- "-$__zeros_job"; done; builtin wait; }; } 2>/dev/null
  fi
  ${TERMINAL}
  # Zsh says a code as it was asked for, such as -1.
  builtin printf '${mark("%s")}' "$(( __zeros_code & 255 ))"
  for __zeros_flag in e u x v; do case $__zeros_flags in *$__zeros_flag*) builtin set -$__zeros_flag;; esac; done
}
# Interrupted by a key, or by a stop. The signal can get lost with the lines that are left out, and comes once more.
__zeros_interrupted() {
  __zeros_code=130
  builtin trap '__zeros_stop=1' USR2
  [ "\${__zeros_stop-}" ] || /bin/sh -c 'trap "" INT TSTP; sleep 0.3'
}
__zeros_again() { ${again}; }
exit() {
  ${QUIET('__zeros_code=${1-$?}; [ "${BASH_SUBSHELL-${ZSH_SUBSHELL-}}" = 0 ] || builtin exit "$__zeros_code"')}
  __zeros_end; __zeros_again
}
builtin trap '${QUIET("__zeros_code=$?")}; __zeros_end; __zeros_again' EXIT
${TERMINAL}
`;

/** `prompt`: read as the first of its files, or run by a shell that ends with it. */
function zshText(mark: (what: string) => string, again: string, prompt: boolean): string {
  const run = `${around(mark, ":", again)}
TRAPUSR2() { [ -z "\${__zeros_stop-}" ] || return 0; __zeros_stop=1; return 143; }
{
  builtin printf '${mark("start")}'
  builtin eval "$__zeros_command"
  ${QUIET("__zeros_code=$?")}
} always {
  ${QUIET(": ${__zeros_code=1}")}
  if (( TRY_BLOCK_INTERRUPT > 0 )); then __zeros_interrupted; fi
  __zeros_end
  TRY_BLOCK_ERROR=0 TRY_BLOCK_INTERRUPT=0
  ${prompt ? `# What it says before a prompt where the last line has no end. It did so before the command.
  [[ -o promptsp && -o promptcr ]] && print -nP -- "\${PROMPT_EOL_MARK-%B%S%#%s%b}\${(l:COLUMNS-1:):-}"$'\\r \\r'` : "__zeros_again"}
  unfunction exit; unfunction -m '__zeros_*'; unset -m '__zeros_*'
}`;
  // What a first prompt sets up, such as a folder's own variables.
  if (!prompt) return `for __zeros_hook in precmd "\${precmd_functions[@]}"; do (( \${+functions[$__zeros_hook]} )) && "$__zeros_hook"; done${run}`;
  return `
/bin/rm -f -- "$ZDOTDIR/.zshenv"; /bin/rmdir -- "$ZDOTDIR"
if [ "$__zeros_zdotdir" ]; then ZDOTDIR=$__zeros_zdotdir; else unset ZDOTDIR; fi; unset __zeros_zdotdir
__zeros_run=${shellQuote(run)}
# After all that a first prompt does, whatever the person's files make of its hooks, and not within a line that they ask for.
__zeros_early() { zle && sched +1 "$1"; }
zmodload zsh/sched && sched +0 '__zeros_early "\${(q)__zeros_run}" 2>/dev/null || builtin eval "$__zeros_run"'
[[ ! -f \${ZDOTDIR:-$HOME}/.zshenv ]] || source "\${ZDOTDIR:-$HOME}/.zshenv"`;
}

/** `files`: the person's own that this shell reads. */
function bashText(mark: (what: string) => string, again: string, files: "login" | "interactive" | null, stopKey: boolean): string {
  const hook = 'builtin eval "${__zeros_run-}"';
  const run = `
case \${__zeros_state-} in
"")
__zeros_state=runs
__zeros_kind() { builtin declare -p PROMPT_COMMAND 2>/dev/null; }
# Ours out of what runs before each prompt.
__zeros_unhook() {
  case $(__zeros_kind) in "declare -a"*) for __zeros_at in "\${!PROMPT_COMMAND[@]}"; do [ "\${PROMPT_COMMAND[__zeros_at]}" != "$__zeros_hook" ] || builtin unset "PROMPT_COMMAND[__zeros_at]"; done;; esac
  PROMPT_COMMAND=\${PROMPT_COMMAND//$'\\n'"$__zeros_hook"/}; PROMPT_COMMAND=\${PROMPT_COMMAND#"$__zeros_hook"}; PROMPT_COMMAND=\${PROMPT_COMMAND#$'\\n'}
  case $(__zeros_kind) in *'=""') builtin unset PROMPT_COMMAND;; esac
}
__zeros_unhook
${around(mark, stopKey ? "builtin trap - DEBUG TSTP; builtin set +T" : ":", again)}
# An older bash ends with a signal that it got back.
__zeros_term='__zeros_stop=1; [ -z "$(builtin trap -p INT)" ] || builtin trap - INT; builtin kill -INT $$'
builtin trap "$__zeros_term" USR2
${stopKey ? `# The key suspends the program in front, which the shell sees before its next one.
builtin trap "$__zeros_term" TSTP; builtin trap '{ [ $? != 148 ]; } 2>/dev/null || { builtin trap - DEBUG; builtin eval "$__zeros_term"; }' DEBUG; builtin set -T` : ""}
# A command that is interrupted ends at the next prompt, before anything else there.
__zeros_own=\${PROMPT_COMMAND-} __zeros_was=$(__zeros_kind)
PROMPT_COMMAND=$__zeros_hook\${__zeros_own:+$'\\n'$__zeros_own}
builtin printf '${mark("start")}'
case $__zeros_was in
"declare -x"*) # What it starts gets the person's own.
  PROMPT_COMMAND=$__zeros_own builtin eval '{ builtin eval "$__zeros_command"; ${QUIET('__zeros_code=$? __zeros_new=("${PROMPT_COMMAND[@]}")')}; }'
  if (( \${#__zeros_new[@]} > 1 )); then PROMPT_COMMAND=("\${__zeros_new[@]}"); else PROMPT_COMMAND=$__zeros_new; fi;;
*) builtin eval "$__zeros_command"
  ${QUIET("__zeros_code=$?")};;
esac;;
*) __zeros_interrupted;;
esac
${stopKey ? "[ $__zeros_code != 148 ] || __zeros_stop=1" : ""}
__zeros_end; __zeros_unhook
builtin unset -f exit \${!__zeros_@} __zeros_end __zeros_again __zeros_interrupted __zeros_kind __zeros_unhook; builtin unset \${!__zeros_@}`;
  const own = { login: `# One that couldn't start as a login shell says that it is one.
builtin shopt -q login_shell || shopt() { [ "$*" = "-q login_shell" ] || builtin shopt "$@"; }
[ ! -r /etc/profile ] || . /etc/profile
for __zeros_file in ~/.bash_profile ~/.bash_login ~/.profile; do [ ! -r "$__zeros_file" ] || { . "$__zeros_file"; break; }; done
builtin unset -f shopt`, interactive: "[ ! -r ~/.bashrc ] || . ~/.bashrc" };
  const known = `builtin export -n __zeros_prompt; __zeros_hook=${shellQuote(hook)} __zeros_run=${shellQuote(run)}`;
  if (!files) return `${known}
case \${PROMPT_COMMAND-} in *__zeros_command=*) PROMPT_COMMAND=\${PROMPT_COMMAND%%__zeros_command=*}; PROMPT_COMMAND=\${PROMPT_COMMAND%$'\\n'}; [ "$PROMPT_COMMAND" ] || builtin unset PROMPT_COMMAND;; esac
${hook}`;
  return `builtin exec 9<&-
if [ -o posix ]; then
  builtin set +o posix; builtin shopt -u inherit_errexit 2>/dev/null
  [ "\${HISTFILE-}" != ~/.sh_history ] || HISTFILE=~/.bash_history
  if [ "\${__zeros_env+x}" ]; then ENV=$__zeros_env; else builtin unset ENV; fi; builtin unset __zeros_env
fi
${known}
${own[files]}
case $(builtin declare -p PROMPT_COMMAND 2>/dev/null) in
"declare -a"*) if (( BASH_VERSINFO[0] * 10 + BASH_VERSINFO[1] > 50 )); then PROMPT_COMMAND+=("$__zeros_hook"); else PROMPT_COMMAND+=$'\\n'$__zeros_hook; fi;;
*) PROMPT_COMMAND=\${PROMPT_COMMAND:+$PROMPT_COMMAND$'\\n'}$__zeros_hook;;
esac`;
}

/** Fish runs it before its first prompt, not at it, where a program would not get the terminal. `leaves`: `exit` and `return`
 * leave a file that is being read, and otherwise all that comes before the first prompt, with the end that is to be said. */
const fishText = (mark: (what: string) => string, leaves: boolean) => `
status job-control full
# What a first prompt sets up, such as a folder's own variables.
emit fish_prompt
function __zeros_end
  set -l code $status
  functions -e __zeros_left
  function __zeros_term --on-signal USR2; end
  if set -q __zeros_stop
    set code 130
    /bin/sh -c '${END_PROGRAMS.replace(/[\\']/g, "\\$&")}' 2>/dev/null
  end
  printf '${mark("%s")}' $code >/dev/tty
  status job-control interactive
  set -e __zeros_stop; set -e __zeros_command
  functions -e __zeros_end
end
# Whatever else let go of the lines.
function __zeros_left --on-event fish_prompt; __zeros_end; end
function __zeros_term --on-signal USR2; set -g __zeros_stop 1; kill -INT $fish_pid; end
printf '${mark("start")}' >/dev/tty
${leaves ? 'if test -n "$__zeros_file"; source $__zeros_file; else; set -e __zeros_file; eval $__zeros_command; end' : "eval $__zeros_command"}`;

/** A place that only this account reads, for a moment. */
const made = (what: string) => `ours=''; for folder in "\${TMPDIR:-/tmp}" /tmp "$HOME"; do ours=$(mktemp ${what} "$folder/zeros.XXXXXXXX" 2>/dev/null) && break; done`;

const BASH_FILES = `files=$1 text=$2 shell=$3; shift 3
export __zeros_prompt="\${PROMPT_COMMAND-}"
if [ "$files" ]; then
  ${made("")}
  [ "$ours" ] && printf %s "$text" >"$ours" && exec 9<"$ours" || exit
  rm -f "$ours"
  # A login shell reads no file of ours, unless it starts as POSIX has it. Apple's own, which is a 3.2, can't even then.
  case $files$("$shell" --version) in login*"version 3."*|interactive*) exec "$shell" --rcfile /dev/fd/9 -i;; esac
  if [ "\${ENV+x}" ]; then export __zeros_env="$ENV"; fi
  export ENV=/dev/fd/9
  exec "$shell" --posix "$@"
fi
export PROMPT_COMMAND="\${PROMPT_COMMAND:+$PROMPT_COMMAND
}$text"
exec "$shell" "$@"`;

const FISH_FILES = `shell=$1; shift
${made("")}
[ -z "$ours" ] || printf '/bin/rm -f -- $__zeros_file; set -e __zeros_file; eval $__zeros_command' >"$ours" || ours=''
export __zeros_file="$ours"
exec "$shell" "$@"`;

const ZSH_FILES = `text=$1 without=$2 shell=$3; shift 3
${made("-d")}
# Where the system's own file, which comes first, says which folder has the person's, none of ours is read. The shell then starts
# anew after the command.
if [ "$ours" ] && [ "$("$shell" -f -c 'print -r -- "\${ZDOTDIR-}"' 2>/dev/null)" = "\${ZDOTDIR-}" ] && printf %s "$text" >"$ours/.zshenv"; then
  export __zeros_zdotdir="\${ZDOTDIR-}" ZDOTDIR="$ours"
  exec "$shell" "$@"
fi
[ -z "$ours" ] || rm -rf -- "$ours"
exec "$shell" "$@" -c "$without"`;

/**
 * The program that opens the terminal of `shell` with `args`, which runs `command` first. Null for a shell that can't. `token`
 * stands in no variable that the command gets. `stopKey`: nothing outside can signal this bash, so TERMINAL_COMMAND_STOP_KEY
 * does.
 */
export function commandShellLaunch(shell: string, args: readonly string[], command: string, token: string, { stopKey = false } = {}): { file: string; args: string[] } | null {
  const kind = commandShell(shell), start = args.includes("-i") ? [...args] : [...args, "-i"];
  const mark = (what: string) => `\\033]${TERMINAL_COMMAND_MARK};${token};${what}\\007`;
  const again = [shell, ...start].map(shellQuote).join(" ");
  if (kind === "fish") {
    const leaves = /\b(exit|return)\b/.test(command);
    const own = [...start, "--init-command", `set -g __zeros_command ${fishHidden(command)}; eval ${fishHidden(fishText(mark, leaves))}`, "--init-command", "__zeros_end"];
    return leaves ? { file: "/bin/sh", args: ["-c", FISH_FILES, "sh", shell, ...own] } : { file: shell, args: own };
  }
  // After its own, so that nothing of it is quoted twice.
  const file = (text: string) => `__zeros_command=${hidden(command)}\nbuiltin eval ${hidden(text)}`;
  if (kind === "zsh") return { file: "/bin/sh", args: ["-c", ZSH_FILES, "sh", ...[true, false].map(prompt => file(zshText(mark, `exec ${again}`, prompt))), shell, ...start] };
  if (kind !== "bash") return null;
  const files = args.includes("-l") ? "login" : args.includes("--norc") ? null : "interactive";
  return { file: "/bin/sh", args: ["-c", BASH_FILES, "sh", files ?? "",
    file(bashText(mark, `builtin unset PROMPT_COMMAND; [ -z "$__zeros_prompt" ] || builtin export PROMPT_COMMAND="$__zeros_prompt"; exec ${again}`, files, stopKey)), shell, ...start] };
}
