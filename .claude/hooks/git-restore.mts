/**
 * Stops a `git restore` or `git checkout` that throws away changes to files, and lets a `git restore` pass that only
 * takes a file out of the next commit. A permission rule can't tell the two apart: `*` is its one wildcard, so what
 * matches `git restore a.ts` also matches `git restore a.ts --staged`, and an allow rule can't make an exception to a
 * deny rule (https://code.claude.com/docs/en/permissions).
 *
 * `git checkout a.ts` and `git checkout HEAD a.ts` throw away the same changes. Only the disk and the branches tell
 * them from `git checkout main`, so it looks there, in each folder that a `cd` or `-C` may lead to. With `--force`
 * any `git checkout` throws them away.
 *
 * `git checkout --ours a.ts` and `git restore --theirs a.ts` pass for a file in conflict that still is as git wrote it:
 * they pick a side of a merge, rebase or cherry-pick, and both sides are in a commit. Each file must be named. Once it is
 * edited, or when `git checkout -m` or `git stash pop` made the conflict, the file holds work that no commit has.
 *
 * It also stops what the deny rules can only match as text, however it is spelled (`git -c a.b=c push -uf`): a forced
 * `git push`, `git switch` or `git clean`, `git reset --hard`, `git stash drop` and `clear`, a `git config` that
 * changes `include.path` or `includeIf.*.path`, which can turn the repository's hooks off (reading those keys passes),
 * and broad process kills (`pkill`, `killall`, `kill -1`, `kill 0`; single-PID `kill "$pid"` and `kill -0 "$pid"` pass).
 *
 * It reads the command as typed. It can't see a command that only the shell puts together: one inside a string
 * (`sh -c "…"`, `eval "…"`, `env -S "…"`), a heredoc that a shell runs (`bash <<'EOF'`), a variable (`$g restore a.ts`), an alias of
 * the shell or of git, or a script that runs it. What `git checkout "$name"` or `xargs git checkout` gets could
 * be a branch as well, so those pass, and `xargs git checkout --` doesn't.
 *
 * The name ends in `.mts` because Node reads `.ts` as CommonJS in a package that is CommonJS, and then `import` fails.
 */

import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import process from "node:process";
import { text } from "node:stream/consumers";

/** A heredoc whose text starts on the next line. When its name has quotes, `$(…)` in it is text too. */
type Heredoc = { readonly name: string; readonly quoted: boolean };

const HEREDOC_RE = /<-?[ \t]*(["'\\]?)([\w.-]+)["']?/y;

/** Far deeper than a real command, and far less than what Node can call. */
const MAX_DEPTH = 200;

/** The commands in a piece of shell, each as the words that it gets: without quotes, comments and redirects. */
function commandsOf(shell: string): readonly (readonly string[])[] {
  const commands: string[][] = [];
  let heredocs: Heredoc[] = [];
  let at = 0;
  let depth = 0;

  const lineEnd = (from: number): number => {
    const end = shell.indexOf("\n", from);
    return end === -1 ? shell.length : end;
  };
  const lineAt = (from: number): string => shell.slice(from, lineEnd(from)).replace(/^\t+/, "");

  // Where each line stands for the last time, so a heredoc with no end costs no search.
  const lastLine = new Map<string, number>();
  for (let line = 0; line < shell.length; line = lineEnd(line) + 1) lastLine.set(lineAt(line), line);

  function readHeredoc({ name, quoted }: Heredoc): void {
    // It has no end, so it is something else: `$((1<<n))`.
    if ((lastLine.get(name) ?? -1) < at) return;
    let end = at;
    while (lineAt(end) !== name) end = lineEnd(end) + 1;
    if (!quoted) readText("", end);
    at = Math.max(at, lineEnd(end) + 1);
  }

  /** Text in which only `$(…)` and backticks are code: up to a closing quote, or the end of a heredoc. */
  function readText(close: string, end = shell.length): string {
    let text = "";
    while (at < end) {
      const char = shell.charAt(at);
      at += 1;
      if (char === close) break;
      if (char === "`" || (char === "$" && shell[at] === "(")) {
        readNested(char);
        // What it gives is for the shell to know, as with a variable: `"$(pwd)/a.ts"` is not `/a.ts`.
        text += "$";
      } else if (char === "\\") {
        at += 1;
      } else {
        text += char;
      }
    }
    return text;
  }

  /** The text in `'…'`, or in `$'…'`, the one kind in which a backslash counts. */
  function readQuote(opened: string): string {
    if (opened === "$") at += 1;
    const start = at;
    while (at < shell.length && shell[at] !== "'") at += opened === "$" && shell[at] === "\\" ? 2 : 1;
    at += 1;
    return shell.slice(start, at - 1);
  }

  function readNested(opened: string): void {
    if (opened !== "`") at += 1;
    readCode(opened === "`" ? opened : ")");
  }

  function readCode(close = ""): void {
    depth += 1;
    if (depth > MAX_DEPTH) throw new RangeError("its commands are nested too deep");
    let words: string[] = [];
    let word: string | undefined;
    let isRedirect = false;

    const add = (text: string): void => {
      word = (word ?? "") + text;
    };
    const endWord = (): void => {
      if (word === undefined) return;
      if (!isRedirect) words.push(word);
      isRedirect = false;
      word = undefined;
    };
    const endCommand = (): void => {
      endWord();
      commands.push(words);
      words = [];
      isRedirect = false;
    };
    const readRedirect = (char: string): void => {
      // The `2` of `2>` is no word of the command.
      if (/^\d+$/.test(word ?? "")) word = undefined;
      endWord();
      HEREDOC_RE.lastIndex = at;
      const [, quote, name] = (char === "<" && HEREDOC_RE.exec(shell)) || [];
      if (name !== undefined) {
        heredocs.push({ name, quoted: quote !== "" });
        at = HEREDOC_RE.lastIndex;
        return;
      }
      while (at < shell.length && "<>&|".includes(shell.charAt(at))) at += 1;
      isRedirect = true;
    };

    while (at < shell.length) {
      const char = shell.charAt(at);
      at += 1;
      if (char === close) break;
      if (char === "`" || (char === "$" && shell[at] === "(")) {
        readNested(char);
        add("$");
      } else if (char === '"') {
        add(readText(char));
      } else if (char === "'" || (char === "$" && shell[at] === "'")) {
        add(readQuote(char));
      } else if (char === "\\") {
        if (shell[at] !== "\n") add(shell.charAt(at));
        at += 1;
      } else if (char === "#" && word === undefined) {
        const ends = close === "`" ? "\n`" : "\n";
        while (at < shell.length && !ends.includes(shell.charAt(at))) at += 1;
      } else if (char === "<" || char === ">") {
        readRedirect(char);
      } else if (char === " " || char === "\t") {
        endWord();
      } else if ("\n;&|()".includes(char)) {
        endCommand();
        if (char === "(") readCode(")");
        if (char === "\n") {
          const due = heredocs;
          heredocs = [];
          for (const heredoc of due) readHeredoc(heredoc);
        }
      } else {
        add(char);
      }
    }
    endCommand();
    depth -= 1;
  }

  readCode();
  return commands;
}

/** Git's own options that take the next word as their value (`handle_options` in git.c). */
const TAKES_VALUE = new Set([
  "-C",
  "-c",
  "--attr-source",
  "--config-env",
  "--git-dir",
  "--namespace",
  "--shallow-file",
  "--super-prefix",
  "--work-tree",
]);

/** The commands of git that this reads. */
const READ_COMMANDS = new Set(["checkout", "clean", "config", "push", "reset", "restore", "stash", "switch"]);

/** One of them: what follows it, the folders of git's own `-C`, and whether `xargs` adds more. */
type GitCall = {
  readonly name: string;
  readonly args: readonly string[];
  readonly folders: readonly string[];
  readonly getsMore: boolean;
  /** Whether only `-C` stands between it and a `git` that starts the command, so nothing in front changes what it does. */
  readonly isPlain: boolean;
};

/** The call in a command, wherever `git` stands: so `do`, `{`, `time`, `xargs` or `find -exec` may come first. */
function gitCall(words: readonly string[]): GitCall | undefined {
  let at = 0;
  while (at < words.length) {
    const isGit = /(?:^|[\\/`])git(?:\.exe)?$/.test(words[at] ?? "");
    at += 1;
    if (!isGit) continue;
    const folders: string[] = [];
    while (words[at]?.startsWith("-") === true) {
      if (words[at] === "-C") folders.push(words[at + 1] ?? "");
      at += TAKES_VALUE.has(words[at] ?? "") ? 2 : 1;
    }
    const name = words[at];
    if (name !== undefined && READ_COMMANDS.has(name)) {
      const isPlain = words[0] === "git" && at === 1 + folders.length * 2;
      return { name, args: words.slice(at + 1), folders, getsMore: words.slice(0, at).includes("xargs"), isPlain };
    }
  }
  return undefined;
}

/** Whether `git restore` changes files with these arguments. Git takes the start of an option, such as `--work`, for the whole. */
function changesFiles(args: readonly string[]): boolean {
  let isStaged = false;
  for (const arg of args) {
    if (arg === "--") break;
    const long = /^--([^=]+)/.exec(arg)?.[1];
    // `-s` takes the rest as its value.
    const short = /^-([^-s][^s]*)/.exec(arg)?.[1] ?? "";
    if (long === "help" || short.includes("h")) return false;
    if (short.includes("W") || (long !== undefined && "worktree".startsWith(long))) return true;
    if (short.includes("S") || (long !== undefined && "staged".startsWith(long))) isStaged = true;
  }
  return !isStaged;
}

/** Names of files that the shell or git looks up. No branch can have one: https://git-scm.com/docs/git-check-ref-format */
const PATTERN_RE = /^:|[*?[]|\{[^{,]*,/;

/** A name as the shell gives it to git. */
function expandHome(name: string): string {
  return name.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => homedir());
}

/** A path as git, and `cd`, read it: `..` takes the name before it away, also when that is a link to somewhere else. */
function pathOf(folder: string, name: string): string {
  return resolve(folder, expandHome(name));
}

/**
 * The folder where a program is after each of these steps, or nothing when one isn't there. Here `..` goes up from where
 * a link leads to. Only the native `realpath` reads it so: the other one takes the names away first.
 */
function realFolder(from: string, steps: readonly string[]): string | undefined {
  try {
    let folder = realpathSync.native(from);
    for (const step of steps) {
      const to = expandHome(step);
      folder = realpathSync.native(isAbsolute(to) ? to : `${folder}/${to}`);
    }
    return folder;
  } catch {
    return undefined;
  }
}

/** Where a `cd` in a command goes, also in `{ cd web`, `if cd web` and `cd -P web`. */
function cdTarget(words: readonly string[]): string | undefined {
  const at = words.indexOf("cd");
  if (at === -1) return undefined;
  const args = words.slice(at + 1);
  const end = args.indexOf("--");
  return (end === -1 ? args.find((arg) => !/^-./.test(arg)) : args[end + 1]) ?? "~";
}

/** The commit that a name stands for, or nothing. */
function commitOf(folder: string, name: string): string | undefined {
  const parse = ["rev-parse", "--verify", "--quiet", `${name}^{commit}`];
  const { status, stdout } = spawnSync("git", parse, { cwd: folder, encoding: "utf8" });
  return status === 0 ? stdout.trim() : undefined;
}

/** Whether an argument of `git checkout` is `--force`, or has `-f` in it. `-b` and `-B` take the rest as their value. */
function isForce(arg: string): boolean {
  return /^-[^-bB]*f/.test(arg) || (/^--f/.test(arg) && "--force".startsWith(arg));
}

/**
 * Whether `git checkout` writes over files with these arguments, in one of these folders. A lone name of a commit is
 * never a file to git, also when a file has that name (`parse_branchname_arg` in builtin/checkout.c).
 */
function overwritesFiles({ args, getsMore }: GitCall, folders: readonly string[]): boolean {
  const end = args.indexOf("--");
  if (args.slice(0, end === -1 ? args.length : end).some(isForce)) return true;
  const names: string[] = [];
  for (const [index, arg] of args.entries()) {
    // Only files stand after it. `git checkout main --` has none, unless xargs adds them.
    if (arg === "--") return getsMore || names.length === 0 || index + 1 < args.length;
    const long = /^--([^=]+)/.exec(arg)?.[1];
    // Git takes only files with a side, which `-2` and `-3` pick too.
    const takesFiles = ["pathspec-from-file", "ours", "theirs"];
    if (long !== undefined && takesFiles.some((option) => option.startsWith(long))) return true;
    if (/^-q?[23]/.test(arg)) return true;
    // These change to a branch or a commit, and git takes no files with them.
    if (long !== undefined && ["orphan", "track", "detach"].some((option) => option.startsWith(long))) return false;
    if (/^-[a-zA-Z]*[bBdt]/.test(arg)) return false;
    if (!arg.startsWith("-")) names.push(arg);
  }
  return names.some(
    (name, index) =>
      PATTERN_RE.test(name) ||
      // Only the first name can be a branch, so what the shell puts after it is a file.
      (index > 0 && name.includes("$")) ||
      (folders.some((folder) => existsSync(pathOf(folder, name))) &&
        (names.length > 1 || !folders.some((folder) => commitOf(folder, name) !== undefined))),
  );
}

/** What stands for a name, or for more than one, to the shell or to git. */
const NOT_ONE_NAME_RE = /^:|[*?[{$]/;

/** The files that a call names, when all that it does is to pick a side for them: `--ours` or `--theirs`. */
function filesOfSide({ args, isPlain }: GitCall): readonly string[] {
  const end = args.indexOf("--");
  const [before, after] = end === -1 ? [args, []] : [args.slice(0, end), args.slice(end + 1)];
  const options = before.filter((arg) => arg.startsWith("-"));
  if (!isPlain || options.length === 0 || options.some((arg) => arg !== "--ours" && arg !== "--theirs")) return [];
  const names = [...before.filter((arg) => !arg.startsWith("-")), ...after];
  return names.some((name) => NOT_ONE_NAME_RE.test(name)) ? [] : names;
}

/** A side of a conflict: its name in the merge made again, which no other text has, and whether git may write another. */
type Side = { readonly name: string; readonly isCalled: (label: string) => boolean };

/**
 * The open merge, cherry-pick or rebase, made again from its commits: its files as the name of a git tree, and the sides
 * by the character that marks them. The base of a merge isn't there: git gives it the same name again.
 */
type Merge = { readonly tree: string; readonly sides: ReadonlyMap<string, Side> };

function mergeAgain(folder: string): Merge | undefined {
  const head = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD"].find((name) => commitOf(folder, name) !== undefined);
  if (head === undefined) return undefined;
  const ours: Side = { name: "HEAD^{commit}", isCalled: (label) => label === "HEAD" };
  const theirs = `${head}^{commit}`;
  const base = `${head}^1`;
  const sides = new Map([["<", ours]]);
  if (head === "MERGE_HEAD") {
    // `git merge` writes the name that it got: a branch, a tag or a commit.
    const commit = commitOf(folder, head);
    sides.set(">", { name: theirs, isCalled: (label) => commitOf(folder, label) === commit });
  } else {
    // The other two bring over what one commit changed. `git rebase --apply` writes the second name of each.
    const show = ["rev-list", "-1", "--no-commit-header", "--format=%h%n%B", head];
    const [id = "", subject = ""] = spawnSync("git", show, { cwd: folder, encoding: "utf8" }).stdout.split("\n");
    const names = [`${id} (${subject})`, subject];
    const baseNames = [`parent of ${id} (${subject})`, "constructed fake ancestor"];
    sides.set(">", { name: theirs, isCalled: (label) => names.includes(label) });
    sides.set("|", { name: base, isCalled: (label) => baseNames.includes(label) });
  }
  const from = head === "MERGE_HEAD" ? [] : [`--merge-base=${base}`];
  const merge = ["merge-tree", "--write-tree", "--no-messages", ...from, ours.name, theirs];
  const tree = /^\w+/.exec(spawnSync("git", merge, { cwd: folder, encoding: "utf8" }).stdout)?.[0];
  return tree === undefined ? undefined : { tree, sides };
}

/** Whether a line is the one that git wrote: the same, or the mark of a conflict with another name of the same side. */
function isSameLine(line: string, again: string, sides: Merge["sides"]): boolean {
  if (line === again) return true;
  const [, mark = "", char = ""] = /^(([<|>])\2{6,} )/.exec(again) ?? [];
  const side = sides.get(char);
  if (side === undefined || !again.startsWith(mark + side.name)) return false;
  // `:a.ts` when one side moved the file, and the `\r` of a CRLF.
  const end = again.slice(mark.length + side.name.length);
  if (!line.startsWith(mark) || !line.endsWith(end)) return false;
  const label = line.slice(mark.length, line.length - end.length);
  return side.isCalled(Buffer.from(label, "latin1").toString("utf8"));
}

/** Reads a regular file without following symlinks, returning undefined if absent, a symlink, or not a regular file. */
function readRegularFile(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Whether a file still is what git wrote in this merge, with the line ends and filters that git gives it on disk. */
function isAsWritten(path: string, { tree, sides }: Merge, folder: string): boolean {
  const bytes = readRegularFile(path);
  if (bytes === undefined) return false;
  const show = ["cat-file", "--filters", `${tree}:./${relative(folder, path)}`];
  const { status, stdout } = spawnSync("git", show, { cwd: folder, maxBuffer: Number.POSITIVE_INFINITY });
  if (status !== 0) return false;
  // Any other encoding makes some different bytes the same.
  const lines = bytes.toString("latin1").split("\n");
  const again = stdout.toString("latin1").split("\n");
  return lines.length === again.length && lines.every((line, at) => isSameLine(line, again[at] ?? "", sides));
}

/**
 * Whether these files are in conflict and nobody worked on them since, in each folder that the call may run in. Where git
 * knows none of them, the call fails and changes nothing.
 */
function areUntouchedConflicts(names: readonly string[], folders: readonly string[]): boolean {
  let isFound = false;
  for (const folder of folders) {
    const wanted = new Set(names.map((name) => pathOf(folder, name)));
    // `-s` lists what `-u` does, and the clean files too: `<mode> <object> <stage>\t<path>`, with stage 0 for those.
    const list = ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...wanted];
    const { status, stdout } = spawnSync("git", list, { cwd: folder, encoding: "utf8" });
    if (status !== 0) return false;
    const found = new Set<string>();
    for (const entry of stdout.split("\0").filter(Boolean)) {
      const path = resolve(folder, entry.slice(entry.indexOf("\t") + 1));
      if (/^\d+ \w+ 0\t/.test(entry) || !wanted.has(path)) return false;
      found.add(path);
    }
    if (found.size === 0) continue;
    const merge = mergeAgain(folder);
    if (merge === undefined || ![...found].every((path) => isAsWritten(path, merge, folder))) return false;
    isFound ||= found.size === wanted.size;
  }
  return isFound;
}

const RESTORE_LOSES_WORK =
  "git restore throws away changes that no commit has: commit them first. To only take a file out of the next commit, use git restore --staged.";
const CHECKOUT_LOSES_WORK =
  "git checkout with a file or --force throws away changes that no commit has: commit them first. To change to a branch, use git switch.";

const INCLUDE_RE = /^include(?:if\..*)?$/i;
const INCLUDE_PATH_RE = /^include(?:if\..*)?\.path$/i;

/** The options of `git config` that take the next word as their value, and what it can do in place of `--get` and the like. */
const CONFIG_TAKES_VALUE = ["--blob", "--comment", "--default", "--file", "--type", "--url", "--value"];
const CONFIG_COMMANDS = new Set(["edit", "get", "list", "remove-section", "rename-section", "set", "unset"]);

/** Whether `git config` changes which other files git reads its settings from. */
function changesInclude(args: readonly string[]): boolean {
  const options: string[] = [];
  const names: string[] = [];
  const words = args.values();
  for (const word of words) {
    if (word === "--") names.push(...words);
    else if (!word.startsWith("-")) names.push(word);
    else {
      options.push(word);
      if (
        /^-z?[ft]$/.test(word) ||
        (word.startsWith("--") && CONFIG_TAKES_VALUE.some((option) => option.startsWith(word)))
      ) {
        words.next();
      }
    }
  }
  const command = CONFIG_COMMANDS.has(names[0] ?? "") ? names.shift() : undefined;
  if (command === "get" || command === "list" || options.some((option) => /^(?:--get|--lis|-z?l)/.test(option))) {
    return false;
  }
  // `git config --rename-section a include` makes `a.path` an include.
  if (command?.endsWith("-section") === true || options.some((option) => /^--re[mn]/.test(option))) {
    return names.some((name) => INCLUDE_RE.test(name));
  }
  // A key alone asks for its value.
  const changes = names.length > 1 || command === "unset" || options.some((option) => option.startsWith("--uns"));
  return changes && INCLUDE_PATH_RE.test(names[0] ?? "");
}

/** Whether `git push` forces updates, mirrors all refs, or pushes a `+` refspec. */
function forcePushes(args: readonly string[]): boolean {
  const words = args.values();
  for (const word of words) {
    if (word === "--") {
      for (const rest of words) if (rest.startsWith("+")) return true;
      return false;
    }
    if (!word.startsWith("-")) {
      if (word.startsWith("+")) return true;
      continue;
    }
    // `-o` takes the rest as its value. Git refuses a shorter `--force`, which could be `--force-with-lease`.
    if (/^-[^-o]*f/.test(word) || word === "--force" || isLong(word, "--mirror", "--m")) return true;
    if (/^-[^-o]*o$/.test(word) || isLong(word, "--push-option", "--pu")) words.next();
  }
  return false;
}

/** Whether an option is this one, such as `--hard`, or a start of it that git takes for the whole. */
function isLong(arg: string, option: string, shortest: string): boolean {
  return option.startsWith(arg) && arg.startsWith(shortest);
}

/** What else loses work or commits, for each command: whether it does with these options and arguments, and why it stops. */
const LOSSES: Readonly<
  Record<string, readonly [loses: (options: readonly string[], args: readonly string[]) => boolean, reason: string]>
> = {
  clean: [
    // `-e` takes the rest as its value.
    (options) => options.some((arg) => /^-[^-e]*f/.test(arg) || isLong(arg, "--force", "--f")),
    "git clean with --force deletes files that no commit has: list them with git clean -n, and leave the deletion to a person.",
  ],
  config: [
    (_, args) => changesInclude(args),
    "git config with include.path or includeIf makes git read other settings, which can turn off the hooks: ask a person to set it. To read it, use git config --get.",
  ],
  push: [
    (_, args) => forcePushes(args),
    "git push with --force, --mirror or a + throws away commits that someone else pushed: use git push --force-with-lease.",
  ],
  reset: [
    (options) => options.some((arg) => isLong(arg, "--hard", "--h")),
    "git reset --hard throws away changes that no commit has: commit them first. To keep them, use git reset --soft or git reset --keep.",
  ],
  stash: [
    (_, [command]) => command === "drop" || command === "clear",
    "git stash drop and git stash clear throw away changes that no commit has: leave the stash, or ask a person to delete it.",
  ],
  switch: [
    // `-c` and `-C` take the rest as their value.
    (options) =>
      options.some((arg) => /^-[^-cC]*f/.test(arg) || arg === "--force" || isLong(arg, "--discard-changes", "--di")),
    "git switch with --force or --discard-changes throws away changes that no commit has: commit them first, and switch without it.",
  ],
};

const PROCESS_KILL_BROAD =
  'pkill and killall can stop unrelated apps on this machine (editors, Docker, agents). Record the PID you started (pid=$!) and stop only that PID with kill "$pid".';

const KILL_ALL_PROCESSES =
  'kill with -1 or 0 signals every process in the session or user account. Stop only a single PID you started with kill "$pid".';

const SHELL_PREFIX_WORDS = new Set([
  "!",
  "{",
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "nohup",
  "builtin",
]);

type WrapperSpec = {
  readonly takesValue: ReadonlySet<string>;
  readonly operands?: number;
  readonly assigns?: boolean;
};

const WRAPPERS: ReadonlyMap<string, WrapperSpec> = new Map([
  ["time", { takesValue: new Set() }],
  ["exec", { takesValue: new Set(["-a"]) }],
  ["nice", { takesValue: new Set(["-n", "--adjustment"]) }],
  [
    "env",
    {
      takesValue: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
      assigns: true,
    },
  ],
  [
    "timeout",
    {
      takesValue: new Set(["-k", "-s", "--kill-after", "--signal"]),
      operands: 1,
    },
  ],
  [
    "xargs",
    {
      takesValue: new Set([
        "-a",
        "-d",
        "-E",
        "-I",
        "-J",
        "-L",
        "-n",
        "-P",
        "-R",
        "-s",
        "--arg-file",
        "--delimiter",
        "--eof",
        "--max-args",
        "--max-chars",
        "--max-lines",
        "--max-procs",
        "--process-slot-var",
        "--replace",
      ]),
    },
  ],
  [
    "sudo",
    {
      takesValue: new Set([
        "-C",
        "-D",
        "-g",
        "-h",
        "-p",
        "-r",
        "-R",
        "-t",
        "-T",
        "-u",
        "-U",
        "--chdir",
        "--chroot",
        "--close-from",
        "--command-timeout",
        "--group",
        "--host",
        "--other-user",
        "--prompt",
        "--role",
        "--type",
        "--user",
      ]),
    },
  ],
]);

const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const ENV_ASSIGN_RE = /^[A-Za-z_]\w*=/;
const BROAD_KILL_BIN_RE = /(?:^|[\\/`])(?:pkill|killall)(?:\.exe)?$/;
const KILL_BIN_RE = /(?:^|[\\/`])kill(?:\.exe)?$/;
const KILL_SIGNAL_FLAG_RE = /^-(?:[A-Za-z][A-Za-z0-9_]*|\d+)$/;

function basenameOf(word: string): string {
  const slash = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  return (slash === -1 ? word : word.slice(slash + 1)).replace(/\.exe$/i, "");
}

function skipWrapper(words: readonly string[], from: number, spec: WrapperSpec): number {
  let at = from;
  while (at < words.length) {
    const arg = words[at] ?? "";
    if (arg === "--") {
      at += 1;
      break;
    }
    if (spec.assigns === true && ENV_ASSIGN_RE.test(arg)) {
      at += 1;
      continue;
    }
    if (!arg.startsWith("-")) break;
    at += spec.takesValue.has(arg) ? 2 : 1;
  }
  return at + (spec.operands ?? 0);
}

/** Index of the executed program in `words`, past assignments and common wrappers (`env`, `nice`, `timeout`, `xargs`, `find -exec`). */
function executedAt(words: readonly string[]): number {
  let at = 0;
  while (at < words.length) {
    const word = words[at] ?? "";
    if (ENV_ASSIGN_RE.test(word) || SHELL_PREFIX_WORDS.has(word)) {
      at += 1;
      continue;
    }
    const base = basenameOf(word);
    if (base === "command") {
      at += 1;
      while (words[at]?.startsWith("-") === true) {
        if (words[at] === "-v" || words[at] === "-V") return words.length;
        at += 1;
        if (words[at - 1] === "--") break;
      }
      continue;
    }
    if (base === "find") {
      const execFlag = words.findIndex((item, index) => index > at && FIND_EXEC_FLAGS.has(item));
      if (execFlag === -1) return at;
      at = execFlag + 1;
      continue;
    }
    const spec = WRAPPERS.get(base);
    if (spec === undefined) break;
    at = skipWrapper(words, at + 1, spec);
  }
  return at;
}

/** Whether `kill` targets `-1` (every user process) or `0` (the whole process group), while leaving single-PID kills open. */
function isBroadKill(args: readonly string[]): boolean {
  let at = 0;
  let hasSignal = false;
  while (at < args.length) {
    const arg = args[at] ?? "";
    if (arg === "--") {
      at += 1;
      break;
    }
    if (arg === "-l" || arg === "-L" || arg === "--list" || arg === "--table" || arg === "-h" || arg === "--help") {
      return false;
    }
    if (!hasSignal && (arg === "-s" || arg === "-n" || arg === "--signal")) {
      hasSignal = true;
      at += 2;
      continue;
    }
    if (!hasSignal && arg.startsWith("--signal=")) {
      hasSignal = true;
      at += 1;
      continue;
    }
    // `-1` alone has no PID after it; `-1 12345` is SIGHUP to PID 12345, and `-0 12345` is a liveness check.
    if (!hasSignal && KILL_SIGNAL_FLAG_RE.test(arg)) {
      if (arg === "-1" && at === args.length - 1) return true;
      hasSignal = true;
      at += 1;
      continue;
    }
    break;
  }
  return args.slice(at).some((pid) => pid === "-1" || pid === "0");
}

function processKillLoss(words: readonly string[]): string | undefined {
  const at = executedAt(words);
  const program = words[at];
  if (program === undefined) return undefined;
  if (BROAD_KILL_BIN_RE.test(program)) return PROCESS_KILL_BROAD;
  if (KILL_BIN_RE.test(program) && isBroadKill(words.slice(at + 1))) return KILL_ALL_PROCESSES;
  return undefined;
}

/** Why a command must not run. */
function lossOf(command: string, cwd: string): string | undefined {
  // Each folder that a `cd` may lead to, from any other: it can fail, or end with its `(…)`.
  const visited = new Set([cwd]);
  const isThere = (steps: readonly string[]): boolean =>
    [...visited].some((folder) => realFolder(folder, steps) !== undefined);
  // A folder that only the shell knows, such as `$dir`, isn't there: then it looks in the one before it.
  const foldersOf = (call: GitCall): readonly string[] => [
    ...new Set([...visited].map((folder) => realFolder(folder, call.folders) ?? realFolder(folder, []) ?? folder)),
  ];
  // Whether a `cd` went to a folder that can't be found from here, or a variable may send git to another one.
  let isLost = false;
  for (const words of commandsOf(command)) {
    const killLoss = processKillLoss(words);
    if (killLoss !== undefined) return killLoss;
    const target = cdTarget(words);
    isLost ||= words.some((word) => word === "pushd" || word === "popd" || word.startsWith("GIT_"));
    if (target !== undefined) {
      isLost ||= !isThere([target]);
      // `cd link/..` ends beside the link, and `cd -P link/..` beside the folder that it leads to.
      const next = [...visited].flatMap((folder) => [pathOf(folder, target), realFolder(folder, [target])]);
      for (const folder of next) if (folder !== undefined && existsSync(folder)) visited.add(folder);
    }
    const call = gitCall(words);
    if (call === undefined) continue;
    const [loses, reason] = LOSSES[call.name] ?? [];
    if (loses !== undefined) {
      const end = call.args.indexOf("--");
      const options = call.args.slice(0, end === -1 ? call.args.length : end).filter((arg) => arg.startsWith("-"));
      if (loses(options, call.args)) return reason;
      continue;
    }
    const losesWork = call.name === "restore" ? changesFiles(call.args) : overwritesFiles(call, foldersOf(call));
    if (!losesWork) continue;
    const files = filesOfSide(call);
    if (files.length > 0 && !isLost && isThere(call.folders) && areUntouchedConflicts(files, foldersOf(call))) continue;
    return call.name === "restore" ? RESTORE_LOSES_WORK : CHECKOUT_LOSES_WORK;
  }
  return undefined;
}

/** A Bash call's command and folder, as in https://code.claude.com/docs/en/hooks ("PreToolUse input"). Another tool has none. */
function bashCallOf(input: unknown): { readonly command: string; readonly cwd: string } {
  if (typeof input !== "object" || input === null) throw new TypeError("the input is no object");
  const {
    cwd,
    tool_name: tool,
    tool_input: given,
  }: { readonly cwd?: unknown; readonly tool_name?: unknown; readonly tool_input?: unknown } = input;
  const folder = typeof cwd === "string" ? cwd : process.cwd();
  if (tool !== "Bash") return { command: "", cwd: folder };
  if (typeof given === "object" && given !== null && "command" in given && typeof given.command === "string") {
    return { command: given.command, cwd: folder };
  }
  throw new TypeError("the Bash call has no command");
}

/** Only 2 stops the command: after any other code it can run. */
function stop(reason: string): void {
  process.stderr.write(`${reason}\n`);
  process.exitCode = 2;
}

try {
  // `readFileSync(0)` fails when the command isn't there yet, or is longer than a pipe holds.
  const { command, cwd } = bashCallOf(JSON.parse(await text(process.stdin)));
  const loss = lossOf(command, cwd);
  if (loss !== undefined) stop(loss);
} catch (error) {
  stop(`The safety hook can't read this command, so it doesn't run. ${String(error)}`);
}
