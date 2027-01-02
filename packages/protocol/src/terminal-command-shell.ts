/**
 * How a shell runs a command first and then is an ordinary terminal (`terminal-command`).
 *
 * It is the person's own shell from the start: its first prompt runs the command, as if it was typed there, with its own job
 * control. So its files run once, and what the command changed is there afterwards. Bash and zsh have no option for that, so a
 * small program starts them with a file of ours that they read first. Nothing of the command stands in the arguments of a
 * program as it reads, since a command may look for programs by their arguments. All of ours is called `__zcmd_`, as a terminal
 * of the app has other `__zeros_` things that stay.
 */
import { execFile } from "node:child_process";
import { TERMINAL_COMMAND_MARK, TERMINAL_COMMAND_STOPS } from "./terminal-command";

/** Ctrl+Z, for a shell that nothing outside can signal: it suspends the program in front, and so the shell hears it. */
export const TERMINAL_COMMAND_STOP_KEY = "\x1a";
/** Tells the shell to run no further line. It means nothing to a shell, and a program that took its place ends with it. */
export const TERMINAL_COMMAND_STOP_SIGNAL = "SIGUSR2";
export const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Which of them a shell is, or null for one that can't start with a command. */
export function commandShell(shell: string): "bash" | "zsh" | "fish" | null {
  return /^(bash|zsh|fish)[-.\d]*$/.exec(shell.split("/").pop()!.replace(/^-/, ""))?.[1] as "bash" | "zsh" | "fish" | undefined ?? null;
}

/** Each letter takes four times its place there, and an argument has an end. */
const withoutNotes = (text: string) => text.replace(/^ *# .*\n/gm, "");
const bytes = (text: string) => [...new TextEncoder().encode(text)].map(byte => `\\x${byte.toString(16).padStart(2, "0")}`).join("");
/** A word that says `text` to bash and zsh, and to nobody else. */
const hidden = (text: string) => `$'${bytes(text)}'`;
/** The same for fish, which says other characters by their number. */
const fishHidden = (text: string) => [...text].map(letter => letter < "\x80" ? bytes(letter) : `\\U${letter.codePointAt(0)!.toString(16).padStart(8, "0")}`).join("");

/**
 * Ends what a command left in the terminal of the shell $1, wherever it was started from: asked first, and forced after a second.
 * What ran there already stays, with all that it starts: $2 is the last program from before the command. Linux has /proc and not
 * always ps, macOS only ps. Fails where neither can be seen. It never touches the shell, a program outside this terminal, nor the
 * one that leads it.
 */
const END_PROGRAMS = `
trap '' INT TERM TSTP
PATH=/usr/bin:/bin shell=$1 before=\${2:-$1} told=' ' turn=0 last=10 here=''
# Started after $1, and $2 not after it. Programs have rising numbers, which start again at some point.
between() { if [ $1 -le $3 ]; then [ $2 -gt $1 ] && [ $2 -le $3 ]; else [ $2 -gt $1 ] || [ $2 -le $3 ]; fi; }
programs() {
  all=''
  if [ -r /proc/$$/stat ]; then
    for at in /proc/$shell /proc/[0-9]*; do
      { read -r line < "$at/stat"; } 2>/dev/null || continue
      set -- \${line##*) }
      [ "$at" != /proc/$shell ] || here=$4
      [ "$4" = "$here" ] && [ "$1" != Z ] && all="$all \${at#/proc/}:$2"
    done
  else
    if [ ! "$here" ]; then
      set -- $(ps -o tty= -p $shell)
      # Without a terminal, "?" would stand for every program that has none.
      case $1 in *[0-9]) here=$1;; *) return 1;; esac
    fi
    # Of this terminal only, and without its name: a Mac goes through all of /dev for each name that it says.
    list=$(ps -t "$here" -o pid= -o ppid= -o stat=) || return
    last=7
    while read -r id from state; do case $state in Z*) ;; *) all="$all $id:$from";; esac; done <<END
$list
END
  fi
  stays=" $$ " more=1 ids=''
  while [ $more ]; do
    more=''
    for one in $all; do
      id=\${one%:*}
      case $stays in *" $id "*) ;; *" \${one#*:} "*) stays="$stays$id " more=1;; *) between $shell $id $before && stays="$stays$id " more=1;; esac
    done
  done
  for one in $all; do
    id=\${one%:*}
    case "$stays$shell $here " in *" $id "*) continue;; esac
    # From outside, the shell goes on meanwhile, and what it starts then is the person's.
    [ $PPID = $shell ] || case $told in *" $id "*|*" \${one#*:} "*) ;; *) [ $turn = 0 ] && between $before $id $$ || continue;; esac
    ids="$ids $id"
  done
  return 0
}
while programs || exit 1; [ "$ids" ]; do
  turn=$((turn + 1))
  for id in $ids; do
    if [ $turn -gt $last ]; then kill -KILL $id
    else case $told in *" $id "*) ;; *) told="$told$id "; kill -TERM $id; kill -CONT $id;; esac; fi
  done 2>/dev/null
  sleep 0.1
done`;

/** The same from outside, for a command whose end was said and that left its programs. `before`: `TerminalCommand.before`. */
export function endCommandPrograms(shell: number, before?: number): void {
  if (process.platform === "win32" || !Number.isSafeInteger(shell) || shell <= 1) return;
  // Not for ever, where one can't be ended at all. It ignores a polite end itself.
  execFile("/bin/sh", ["-c", END_PROGRAMS, "sh", String(shell), String(before ?? "")], { cwd: "/", env: {}, timeout: 10_000, killSignal: "SIGKILL" }, () => {});
}

/** Said right before the command, with the number of the last program from before it. */
const starts = (mark: (what: string) => string) => `__zcmd_before=$(/bin/sh -c 'echo $$'); builtin printf '${mark("start%s")}' "$__zcmd_before"`;

/** A command may have sent its own output somewhere else. */
const TERMINAL = "[ -t 0 ] && [ -t 1 ] && [ -t 2 ] || exec <>/dev/tty >&0 2>&0";

/** Said last, whoever ends the command. Nothing of ours shows up in what \`set -x\` says. */
const QUIET = (first: string) => `{ ${first}; builtin set +xv; } 2>/dev/null`;

/** What the command wants done at the shell's exit is done at a real one, whose code is then the command's. Whatever still runs in
 * the terminal ends after that, as nobody could see or stop it any more. Once the shell is gone, macOS doesn't say what belonged
 * to it. `own`: that the command set something. `leave`: bash says a word when it leaves. Zsh would tell a function nothing about
 * the shell's own, except for this way to set it, which its subshells get as well. `jobs`: the numbers of what runs in the
 * background. */
const EXIT_TRAP = {
  bash: { set: (text: string) => `builtin trap ${shellQuote(text)} EXIT`, own: 'case $(builtin trap -p EXIT) in ""|*__zcmd_end*) false;; esac', gone: "builtin trap - EXIT", jobs: "$(builtin jobs -p)",
    leave: 'builtin eval "set -- $(builtin trap -p EXIT)"; exec 9>&2 2>/dev/null; builtin trap "exec 2>&9 9>&-; ( builtin exit $__zcmd_code ); $3\n__zcmd_programs" EXIT' },
  zsh: { set: (text: string) => `builtin trap - EXIT; () { setopt localoptions posixtraps; TRAPEXIT() { (( ZSH_SUBSHELL )) || { ${text}; }; }; }`, own: "(( ! ${+functions[TRAPEXIT]} ))", gone: "unfunction TRAPEXIT", jobs: "${${(v)jobstates#*:*:}%%=*}",
    leave: "unsetopt checkjobs monitor; typeset -ga zshexit_functions; zshexit_functions+=(__zcmd_programs)" },
};

/** For bash and zsh. `again`: the shell that follows one that the command left. */
const around = (trap: typeof EXIT_TRAP.bash, mark: (what: string) => string, again: string, stopKey = false) => `
__zcmd_flags=$-
# Ends what the command started in this terminal.
__zcmd_programs() {
  { /bin/sh -c ${shellQuote(END_PROGRAMS)} sh $$ "\${__zcmd_before-}" || for __zcmd_how in "kill -TERM -- -" "wait "; do
    for __zcmd_job in ${trap.jobs}; do
      { [ "$__zcmd_job" -gt $$ ] && [ "$__zcmd_job" -le "\${__zcmd_before:-0}" ]; } || builtin eval "builtin $__zcmd_how$__zcmd_job"
    done
  done; } 2>/dev/null
}
__zcmd_end() {
  # Whoever stops it may still send the signal, which would end a shell that has no word for it.
  { builtin set +euxv; builtin trap : USR2; ${stopKey ? "builtin trap - DEBUG TSTP; builtin set +T" : ":"}; } 2>/dev/null
  if [ "\${__zcmd_stop-}" ]; then
    __zcmd_code=130
    # Heard once is enough: it would cut the wait for what the command left short.
    builtin trap "" USR2
    # Without the acknowledgement Ctrl+C can interrupt cleanup. Never write the mark to a redirected file.
    { builtin printf '${mark(TERMINAL_COMMAND_STOPS)}' >/dev/tty || { [ -t 1 ] && builtin printf '${mark(TERMINAL_COMMAND_STOPS)}'; }; } 2>/dev/null
    # A program that doesn't end keeps the end from being said, and is then ended with this shell.
    __zcmd_programs
    builtin trap : USR2
  fi
  if ${trap.own}; then
    # All that is left goes with the shell.
    __zcmd_before=''
    [ -z "\${__zcmd_stop-}" ] || builtin trap "" INT
    # One within that comes before what would follow. Zsh goes on to it all the same.
    function exit { { __zcmd_last=$?; [ "\${BASH_SUBSHELL-1}" != 0 ] || __zcmd_programs; ( builtin exit $__zcmd_last ); } 2>/dev/null; builtin exit "$@" 2>/dev/null; }
    # Zsh that leaves already only takes the code, and comes back to whoever called this.
    __zcmd_again() { :; }
    ${trap.leave}; builtin exit "$__zcmd_code"
  fi
  { ${trap.gone}; } 2>/dev/null
  ${TERMINAL}
  # Zsh says a code as it was asked for, such as -1.
  builtin printf '${mark("%s")}' "$(( __zcmd_code & 255 ))"
  for __zcmd_flag in e u x v; do case $__zcmd_flags in *$__zcmd_flag*) builtin set -$__zcmd_flag;; esac; done
}
# Interrupted by a key, or by a stop. The signal can get lost with the lines that are left out, and comes again.
__zcmd_interrupted() {
  __zcmd_code=130
  [ "\${__zcmd_stop-}" ] || { builtin trap '__zcmd_stop=1; builtin trap "" USR2' USR2; ${stopKey ? "builtin trap __zcmd_stop=1 TSTP; builtin set +m; " : ""}/bin/sh -c 'trap "" INT TSTP; sleep 0.3'; }${stopKey ? "\n  builtin set -m" : ""}
}
__zcmd_again() { ${again}; }
# In a way that has no trouble with an alias of that name.
function exit {
  ${QUIET('__zcmd_code=${1-$?}; [ "${BASH_SUBSHELL-${ZSH_SUBSHELL-}}" = 0 ] || builtin exit "$__zcmd_code"')}
  __zcmd_end; __zcmd_again
}
${trap.set(`${QUIET("__zcmd_code=$?")}; __zcmd_end; __zcmd_again`)}
${TERMINAL}
`;

const ZSH_PLACES = [1, 2, 3, 4, 5, 6];

/** `prompt`: read as the first of its files, or run by a shell that ends with it. */
function zshText(mark: (what: string) => string, again: string, prompt: boolean): string {
  const run = `${around(EXIT_TRAP.zsh, mark, again)}
TRAPUSR2() { [ -z "\${__zcmd_stop-}" ] || return 0; __zcmd_stop=1; return 143; }
{
  ${starts(mark)}
  builtin eval "${prompt ? `{ builtin disown ${ZSH_PLACES.map(place => `%${place}`).join(" ")}; } 2>/dev/null; ` : ""}$__zcmd_command"
  ${QUIET("__zcmd_code=$?")}
} always {
  ${QUIET(": ${__zcmd_code=1}")}
  if (( TRY_BLOCK_INTERRUPT > 0 )); then __zcmd_interrupted; fi
  __zcmd_end
  TRY_BLOCK_ERROR=0 TRY_BLOCK_INTERRUPT=0
  ${prompt ? `# What it says before a prompt where the last line has no end. It did so before the command.
  [[ -o promptsp && -o promptcr ]] && print -nP -- "\${PROMPT_EOL_MARK-%B%S%#%s%b}\${(l:COLUMNS-1:):-}"$'\\r \\r'` : "__zcmd_again"}
  unfunction -m exit TRAPEXIT '__zcmd_*'; unset -m '__zcmd_*'
}`;
  // What a first prompt sets up, such as a folder's own variables.
  if (!prompt) return `for __zcmd_hook in precmd "\${precmd_functions[@]}"; do (( \${+functions[$__zcmd_hook]} )) && "$__zcmd_hook"; done${run}`;
  return `
/bin/rm -f -- "$ZDOTDIR/.zshenv"; /bin/rmdir -- "$ZDOTDIR"
if [ "$__zcmd_zdotdir" ]; then ZDOTDIR=$__zcmd_zdotdir; else unset ZDOTDIR; fi; unset __zcmd_zdotdir
__zcmd_run=${shellQuote(run)}
# After all that a first prompt does, whatever the person's files make of its hooks, and not within a line that they ask for.
# A prompt may erase what stands there when it is first worked out, so that comes before the command as well.
# Zsh counts what is around a program among its jobs. For the first ones of the command to be 1, 2 and so on, others keep the
# places until it runs.
zmodload zsh/sched && sched +0 'zle 2>/dev/null || { : "\${(%%)PROMPT}"; } always { TRY_BLOCK_ERROR=0; }
[[ -o monitor ]] && __zcmd_jobs=1; unsetopt monitor; ${ZSH_PLACES.map(() => "/bin/sleep 3 &").join(" ")}
(( \${+__zcmd_jobs} )) && setopt monitor; zle 2>/dev/null || builtin eval "$__zcmd_run"'
[[ ! -f \${ZDOTDIR:-$HOME}/.zshenv ]] || source "\${ZDOTDIR:-$HOME}/.zshenv"`;
}

/** `files`: the person's own that this shell reads. */
function bashText(mark: (what: string) => string, again: string, files: "login" | "interactive" | null, stopKey: boolean): string {
  const hook = 'builtin eval "${__zcmd_run-}"';
  const run = `
case \${__zcmd_state-} in
"")
__zcmd_state=runs
__zcmd_kind() { builtin declare -p PROMPT_COMMAND 2>/dev/null; }
# Ours out of what runs before each prompt.
__zcmd_unhook() {
  case $(__zcmd_kind) in "declare -a"*) for __zcmd_at in "\${!PROMPT_COMMAND[@]}"; do [ "\${PROMPT_COMMAND[__zcmd_at]}" != "$__zcmd_hook" ] || builtin unset "PROMPT_COMMAND[__zcmd_at]"; done;; esac
  PROMPT_COMMAND=\${PROMPT_COMMAND//$'\\n'"$__zcmd_hook"/}; PROMPT_COMMAND=\${PROMPT_COMMAND#"$__zcmd_hook"}; PROMPT_COMMAND=\${PROMPT_COMMAND#$'\\n'}
  case $(__zcmd_kind) in *'=""') builtin unset PROMPT_COMMAND;; esac
}
__zcmd_unhook
${around(EXIT_TRAP.bash, mark, again, stopKey)}
# Heard once is enough: said again, it would interrupt what follows. An older bash ends with a signal that it got back.
__zcmd_term='__zcmd_stop=1; builtin trap "" USR2; [ -z "$(builtin trap -p INT)" ] || builtin trap - INT; builtin kill -INT $$'
builtin trap "$__zcmd_term" USR2
${stopKey ? `# The key suspends the program in front, which the shell sees before its next one.
builtin trap "$__zcmd_term" TSTP; builtin trap '{ [ $? != 148 ]; } 2>/dev/null || { builtin trap - DEBUG; builtin eval "$__zcmd_term"; }' DEBUG; builtin set -T` : ""}
# A command that is interrupted ends at the next prompt, before anything else there.
__zcmd_own=\${PROMPT_COMMAND-} __zcmd_was=$(__zcmd_kind)
PROMPT_COMMAND=$__zcmd_hook\${__zcmd_own:+$'\\n'$__zcmd_own}
${starts(mark)}
case $__zcmd_was in
"declare -x"*) # What it starts gets the person's own.
  PROMPT_COMMAND=$__zcmd_own builtin eval '{ builtin eval "$__zcmd_command"; ${QUIET('__zcmd_code=$? __zcmd_new=("${PROMPT_COMMAND[@]}")')}; }'
  if (( \${#__zcmd_new[@]} > 1 )); then PROMPT_COMMAND=("\${__zcmd_new[@]}"); else PROMPT_COMMAND=$__zcmd_new; fi;;
*) builtin eval "$__zcmd_command"
  ${QUIET("__zcmd_code=$?")};;
esac;;
*) __zcmd_interrupted;;
esac
${stopKey ? "[ $__zcmd_code != 148 ] || __zcmd_stop=1" : ""}
__zcmd_end; __zcmd_unhook
builtin unset -f exit \${!__zcmd_@} __zcmd_programs __zcmd_end __zcmd_again __zcmd_interrupted __zcmd_kind __zcmd_unhook; builtin unset \${!__zcmd_@}`;
  const own = { login: `# One that couldn't start as a login shell says that it is one.
builtin shopt -q login_shell || shopt() { [ "$*" = "-q login_shell" ] || builtin shopt "$@"; }
[ ! -r /etc/profile ] || . /etc/profile
for __zcmd_file in ~/.bash_profile ~/.bash_login ~/.profile; do [ ! -r "$__zcmd_file" ] || { . "$__zcmd_file"; break; }; done
builtin unset -f shopt`, interactive: "[ ! -r ~/.bashrc ] || . ~/.bashrc" };
  const known = `builtin export -n __zcmd_prompt; __zcmd_hook=${shellQuote(hook)} __zcmd_run=${shellQuote(run)}`;
  if (!files) return `${known}
case \${PROMPT_COMMAND-} in *__zcmd_command=*) PROMPT_COMMAND=\${PROMPT_COMMAND%%__zcmd_command=*}; PROMPT_COMMAND=\${PROMPT_COMMAND%$'\\n'}; [ "$PROMPT_COMMAND" ] || builtin unset PROMPT_COMMAND;; esac
${hook}`;
  return `exec 9<&-
if [ -o posix ]; then
  builtin set +o posix; builtin shopt -u inherit_errexit 2>/dev/null
  [ "\${HISTFILE-}" != ~/.sh_history ] || HISTFILE=~/.bash_history
  if [ "\${__zcmd_env+x}" ]; then ENV=$__zcmd_env; else builtin unset ENV; fi; builtin unset __zcmd_env
fi
${known}
${own[files]}
case $(builtin declare -p PROMPT_COMMAND 2>/dev/null) in
"declare -a"*) if (( BASH_VERSINFO[0] * 10 + BASH_VERSINFO[1] > 50 )); then PROMPT_COMMAND+=("$__zcmd_hook"); else PROMPT_COMMAND+=$'\\n'$__zcmd_hook; fi;;
*) PROMPT_COMMAND=\${PROMPT_COMMAND:+$PROMPT_COMMAND$'\\n'}$__zcmd_hook;;
esac`;
}

/** Fish runs it before its first prompt, not at it, where a program would not get the terminal. `leaves`: `exit` and `return`
 * leave a file that is being read, and otherwise all that comes before the first prompt, with the end that is to be said. */
const fishText = (mark: (what: string) => string, leaves: boolean) => `
status job-control full
# What a first prompt sets up, such as a folder's own variables.
emit fish_prompt
function __zcmd_end
  set -l code $status
  functions -e __zcmd_left
  function __zcmd_term --on-signal USR2; end
  if set -q __zcmd_stop
    set code 130
    printf '${mark(TERMINAL_COMMAND_STOPS)}' >/dev/tty
    if not /bin/sh -c '${END_PROGRAMS.replace(/[\\']/g, "\\$&")}' sh $fish_pid $__zcmd_before 2>/dev/null
      set -l left
      for id in (jobs -p | string match -r '^\\d+$'); test $id -gt $fish_pid -a $id -le "0$__zcmd_before"; or set -a left $id; end
      test -n "$left"; and kill $left; and wait $left
    end
  end
  printf '${mark("%s")}' $code >/dev/tty
  status job-control interactive
  set -e __zcmd_stop; set -e __zcmd_before; set -e __zcmd_command
  functions -e __zcmd_end
end
# Whatever else let go of the lines.
function __zcmd_left --on-event fish_prompt; __zcmd_end; end
# Heard once is enough: said again, it would interrupt what follows.
function __zcmd_term --on-signal USR2; set -q __zcmd_stop; and return; set -g __zcmd_stop 1; kill -INT $fish_pid; end
set -g __zcmd_before (/bin/sh -c 'echo $$')
printf '${mark("start%s")}' "$__zcmd_before" >/dev/tty
${leaves ? 'if test -n "$__zcmd_file"; source $__zcmd_file; else; set -e __zcmd_file; eval $__zcmd_command; end' : "eval $__zcmd_command"}`;

/** A place that only this account reads, for a moment. */
const made = (what: string) => `ours=''; for folder in "\${TMPDIR:-/tmp}" /tmp "$HOME"; do ours=$(mktemp ${what} "$folder/zeros.XXXXXXXX" 2>/dev/null) && break; done`;

const BASH_FILES = `files=$1 text=$2 shell=$3; shift 3
export __zcmd_prompt="\${PROMPT_COMMAND-}"
if [ "$files" ]; then
  ${made("")}
  [ "$ours" ] && printf %s "$text" >"$ours" && exec 9<"$ours" || exit
  rm -f "$ours"
  # A login shell reads no file of ours, unless it starts as POSIX has it. Apple's own, which is a 3.2, can't even then.
  case $files$("$shell" --version) in login*"version 3."*|interactive*) exec "$shell" --rcfile /dev/fd/9 -i;; esac
  if [ "\${ENV+x}" ]; then export __zcmd_env="$ENV"; fi
  export ENV=/dev/fd/9
  exec "$shell" --posix "$@"
fi
export PROMPT_COMMAND="\${PROMPT_COMMAND:+$PROMPT_COMMAND
}$text"
exec "$shell" "$@"`;

const FISH_FILES = `shell=$1; shift
${made("")}
[ -z "$ours" ] || printf '/bin/rm -f -- $__zcmd_file; set -e __zcmd_file; eval $__zcmd_command' >"$ours" || ours=''
export __zcmd_file="$ours"
exec "$shell" "$@"`;

const ZSH_FILES = `text=$1 without=$2 shell=$3; shift 3
${made("-d")}
# Where the system's own file, which comes first, says which folder has the person's, none of ours is read. The shell then starts
# anew after the command.
if [ "$ours" ] && [ "$("$shell" -f -c 'print -r -- "\${ZDOTDIR-}"' 2>/dev/null)" = "\${ZDOTDIR-}" ] && printf %s "$text" >"$ours/.zshenv"; then
  export __zcmd_zdotdir="\${ZDOTDIR-}" ZDOTDIR="$ours"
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
    const own = [...start, "--init-command", `set -g __zcmd_command ${fishHidden(command)}; eval ${fishHidden(withoutNotes(fishText(mark, leaves)))}`, "--init-command", "__zcmd_end"];
    return leaves ? { file: "/bin/sh", args: ["-c", FISH_FILES, "sh", shell, ...own] } : { file: shell, args: own };
  }
  // After its own, so that nothing of it is quoted twice.
  const file = (text: string) => `__zcmd_command=${hidden(command)}\nbuiltin eval ${hidden(withoutNotes(text))}`;
  if (kind === "zsh") return { file: "/bin/sh", args: ["-c", ZSH_FILES, "sh", ...[true, false].map(prompt => file(zshText(mark, `exec ${again}`, prompt))), shell, ...start] };
  if (kind !== "bash") return null;
  const files = args.includes("-l") ? "login" : args.includes("--norc") ? null : "interactive";
  return { file: "/bin/sh", args: ["-c", BASH_FILES, "sh", files ?? "",
    file(bashText(mark, `builtin unset PROMPT_COMMAND; [ -z "$__zcmd_prompt" ] || builtin export PROMPT_COMMAND="$__zcmd_prompt"; exec ${again}`, files, stopKey)), shell, ...start] };
}
