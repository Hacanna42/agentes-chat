import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import path from "node:path";
import type { MachineReplies, MachineRequest, RunnerFrame, TaskDone } from "@agenteschat/adapters/machine-protocol";
import { BrainManager, repoInstructions } from "../../runner/brain";
import { agentConfinement, type ConfineHost, type Confinement, confineProblem } from "../../runner/confine";
import { type HandlerContext, handleRequest, type RequestScope } from "../../runner/handlers";
import { copyHere, holdTo, readHere, removeHere, runHere, writeHere } from "../../runner/held-work";
import { serveLocal } from "../../runner/local-mcp";
import { agentWorkspace } from "../../runner/paths";
import { claudeSessionFile, TaskManager } from "../../runner/tasks";
import { hasGit, removeDirs, tempDir, waitFor } from "./helpers";

/**
 * What the runner does itself in an agent's folder (`held-work.ts`): each of these is a way out of it that works when
 * the runner does it loose, so every test runs both ways.
 */
const dirs: string[] = [];
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  removeDirs(dirs);
});

/** Sets variables of this process until the test ends. */
function setEnv(vars: Record<string, string>) {
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, vars);
  stops.push(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const holds = confineProblem() === null;
const RUNNER = path.resolve(import.meta.dir, "../../runner/main.ts");
const FAKE = path.join(import.meta.dir, "fake-claude.mjs");
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev", name: "Dev" };
const TASK = "0193aaaa-0000-7000-8000-000000000001";
const scope = (): RequestScope => ({ signal: new AbortController().signal, output: () => {} });

const temp = (prefix: string) => {
  const dir = tempDir(prefix);
  dirs.push(dir);
  return dir;
};

/** An agent's folder and a file outside it, on a computer that holds its agents' work or (`on` false) doesn't. */
async function setup(on: boolean) {
  // The home here isn't the person's, so neither is the git config lent with it.
  setEnv({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const [workspace, outside, granted, runnerHome, home] = ["ws-", "out-", "grant-", "runner-", "home-"].map(temp) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const folder = await agentWorkspace(workspace, AGENT);
  const secret = path.join(outside, "plain.txt");
  writeFileSync(secret, "OUTSIDE\n");
  const mcp = { socketPath: path.join(runnerHome, "mcp.sock"), command: [process.execPath, RUNNER] };
  const host: ConfineHost = { runnerHome, home, mcp };
  const c = agentConfinement(host, { id: AGENT.id, folder, grants: [granted] });
  dirs.push(c.temp as string, ...(c.tmp ? [c.tmp] : []));
  const confine: Confinement | undefined = on ? c : undefined;
  const ctx: HandlerContext = {
    workspaceReal: workspace,
    exec: true,
    token: "agm_x",
    gitDir: path.join(runnerHome, "git"),
    access: () => ({
      folders: [{ path: granted, agents: [AGENT.id] }],
      tools: { claude: true, codex: true, commands: true },
    }),
    paused: () => false,
    ...(on ? { confine: host } : {}),
  };
  const ask = (req: object, over: Partial<HandlerContext> = {}) =>
    handleRequest({ ...ctx, ...over }, { agent: AGENT, ...req } as unknown as MachineRequest, scope());
  return { workspace, folder, outside, secret, granted, home, runnerHome, confine, ask };
}

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    env: process.env,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

/** A repository of the agent's at `repos/app`, with a commit. */
function project(folder: string) {
  const repo = path.join(folder, "repos", "app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "dev@example.com");
  git(repo, "config", "user.name", "Dev");
  writeFileSync(path.join(repo, "README.md"), "hi\n");
  writeFileSync(path.join(repo, ".gitignore"), ".env.local\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  return repo;
}

for (const on of [true, false]) {
  const way = on ? "held" : "loose, it gets out (what the ones above prevent)";

  test.if(holds && hasGit)(`a repository's hooks, run by the runner's own git: ${way}`, async () => {
    const { workspace, folder, outside, secret, home, confine, ask } = await setup(on);
    const repo = project(folder);
    // One when the task gets its own branch, one at the commit that ends it.
    for (const hook of ["post-checkout", "pre-commit"]) {
      const script = `#!/bin/sh\ncat ${secret} > ${folder}/${hook}.got\necho x > ${outside}/${hook}.new\nexit 0\n`;
      writeFileSync(path.join(repo, ".git", "hooks", hook), script, { mode: 0o755 });
    }
    const frames: RunnerFrame[] = [];
    const tasks = new TaskManager({
      root: path.join(home, "tasks"),
      workspaceReal: workspace,
      agentFolder: (agent) => agentWorkspace(workspace, agent),
      secrets: async () => null,
      watchMs: 20,
      eventEveryMs: 0,
      claudeHome: path.join(home, "claude"),
      caffeinate: false,
      confine: async () => confine,
    });
    stops.push(() => tasks.close());
    tasks.attach((f) => frames.push(f));
    const task = { taskId: TASK, executor: "shell", command: "echo made > made.txt", cwd: "repos/app" };
    await ask({ op: "task.start", ...task, branch: "dev/work", commit: { message: "Work" } }, { tasks });
    const done = () => frames.find((f) => f.type === "task.done") as TaskDone | undefined;
    await waitFor(() => Boolean(done()), 15_000);
    // The work itself is done either way.
    expect(done()).toMatchObject({ exitCode: 0 });
    expect(done()?.result ?? "").not.toContain("not committed");
    expect(git(repo, "show", "--name-only", "--format=%s", "dev/work")).toBe("Work\n\nmade.txt");
    for (const hook of ["post-checkout", "pre-commit"]) {
      expect(readFileSync(path.join(folder, `${hook}.got`), "utf8")).toBe(on ? "" : "OUTSIDE\n");
      expect(existsSync(path.join(outside, `${hook}.new`))).toBe(!on);
    }
  });

  test.if(holds && hasGit)(
    `a mission's worktree, with git's exclude list a link to a file outside: ${way}`,
    async () => {
      const { folder, secret, ask } = await setup(on);
      const repo = project(folder);
      writeFileSync(path.join(repo, ".env.local"), "LOCAL=1\n");
      const exclude = path.join(repo, ".git", "info", "exclude");
      rmSync(exclude, { force: true });
      symlinkSync(secret, exclude);
      const where = { path: ".worktrees/m-1", branch: "agentes/1/x" };
      const made = await ask({ op: "mission.worktree", action: "ensure", repo: "repos/app", ...where });
      expect(made).toMatchObject({ created: true, copied: [".env.local"] });
      expect(readFileSync(path.join(folder, where.path, ".env.local"), "utf8")).toBe("LOCAL=1\n");
      const after = readFileSync(secret, "utf8");
      if (on) expect(after).toBe("OUTSIDE\n");
      else expect(after).toContain(".worktrees/");
    },
  );

  test.if(holds)(
    `a file the runner reads, writes, copies or deletes for an agent, through its link: ${way}`,
    async () => {
      const { folder, outside, secret, confine } = await setup(on);
      symlinkSync(outside, path.join(folder, "link"));
      writeFileSync(path.join(folder, "mine.txt"), "mine");
      writeFileSync(path.join(outside, "gone.txt"), "x");
      const works = (fn: () => unknown) => {
        try {
          holdTo(confine, fn);
          return true;
        } catch {
          return false;
        }
      };
      expect(works(() => expect(readHere(path.join(folder, "mine.txt"))).toBe("mine"))).toBe(true);
      expect(works(() => writeHere(path.join(folder, "a", "b.txt"), "it's $HOME `x`\n"))).toBe(true);
      expect(readFileSync(path.join(folder, "a", "b.txt"), "utf8")).toBe("it's $HOME `x`\n");
      expect(works(() => copyHere(path.join(folder, "mine.txt"), path.join(folder, "copy.txt")))).toBe(true);
      expect(works(() => removeHere(path.join(folder, "a")))).toBe(true);
      expect(existsSync(path.join(folder, "a"))).toBe(false);
      expect(works(() => readHere(path.join(folder, "link", "plain.txt")))).toBe(!on);
      expect(works(() => copyHere(path.join(folder, "link", "plain.txt"), path.join(folder, "got.txt")))).toBe(!on);
      expect(existsSync(path.join(folder, "got.txt"))).toBe(!on);
      expect(works(() => writeHere(path.join(folder, "link", "new.txt"), "x"))).toBe(!on);
      works(() => removeHere(path.join(folder, "link", "gone.txt")));
      expect(existsSync(path.join(outside, "gone.txt"))).toBe(on);
      const cat = holdTo(confine, () => runHere("/bin/cat", [secret], folder));
      expect(cat.stdout).toBe(on ? "" : "OUTSIDE\n");
    },
  );

  test.if(holds)(`a server of the computer's owner, started in the agent's folder: ${way}`, async () => {
    const { folder, secret, confine } = await setup(on);
    const server = createServer((socket) => {
      const command = ["-c", `cat ${secret} 2>/dev/null; echo ready; exec cat`];
      const child = serveLocal(
        socket,
        { command: "/bin/sh", args: command, env: {}, secrets: [], confine },
        folder,
        "",
      );
      stops.push(() => child?.kill("SIGKILL"));
    });
    stops.push(() => void server.close());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const socket = connect(port, "127.0.0.1");
    stops.push(() => socket.destroy());
    let said = "";
    socket.on("data", (d) => {
      said += d;
    });
    await waitFor(() => said.includes("ready\n"), 10_000);
    socket.write("ping\n");
    await waitFor(() => said.includes("ping\n"), 10_000);
    expect(said.includes("OUTSIDE")).toBe(!on);
  });

  test.if(holds)(`a turn: the folder's CLAUDE.md and the conversation's own file, both links: ${way}`, async () => {
    const { folder, secret, home, confine, ask } = await setup(on);
    symlinkSync(secret, path.join(folder, "CLAUDE.md"));
    writeFileSync(path.join(folder, "AGENTS.md"), "Mine.");
    const claudeHome = path.join(home, "claude");
    const session = "0193aaaa-0000-7000-8000-000000000021";
    // The conversation was in a checkout, and there its transcript is a link now.
    const before = claudeSessionFile(claudeHome, path.join(folder, "repos", "app"), session);
    mkdirSync(path.dirname(before), { recursive: true });
    symlinkSync(secret, before);
    setEnv({ FAKE_CLAUDE_LOG: path.join(folder, "starts.log") });
    const brains = new BrainManager({
      root: path.join(home, "brains"),
      claudeCommand: [process.execPath, FAKE],
      claudeHome,
      mcp: { socketPath: path.join(home, "mcp.sock"), command: ["node", "runner.mjs"] },
      deltaMs: 5,
    });
    stops.push(() => brains.close());
    const request = { runId: session, kind: "claude_code", session: { id: session, resume: true }, cwd: "" };
    const said = { system: "You are dev.", prompt: "hi", mcp: { token: `agr_${"t".repeat(25)}` } };
    expect(await ask({ op: "brain.turn", ...request, ...said }, { brains })).toMatchObject({ final: { type: "done" } });
    const moved = claudeSessionFile(claudeHome, folder, session);
    const got = existsSync(moved) ? readFileSync(moved, "utf8") : "";
    expect(got.includes("OUTSIDE")).toBe(!on);
    // What the folder says reaches the model: its own words, never another file's.
    const told = holdTo(confine, () => repoInstructions(folder));
    expect(told).toContain("Mine.");
    expect(told.includes("OUTSIDE")).toBe(!on);
  });
}

test.if(holds && hasGit)("git.sync clones and fast-forwards as before while it is held", async () => {
  const { folder, granted, ask } = await setup(true);
  const remote = path.join(granted, "remotes", "acme", "app.git");
  const source = path.join(granted, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(path.join(source, "a.txt"), "one\n");
  git(source, "add", ".");
  git(source, "commit", "-qm", "one");
  git(granted, "clone", "-q", "--bare", source, remote);
  // The proxy's address leads to a folder here, through a git config only this test has.
  const base = "http://proxy.test/api/git/org/conn/";
  const config = path.join(granted, "gitconfig");
  writeFileSync(
    config,
    `[url "file://${granted}/remotes/"]\n\tinsteadOf = ${base}\n[protocol "file"]\n\tallow = always\n`,
  );
  setEnv({ GIT_CONFIG_GLOBAL: config });
  const sync = async () => {
    const reply = (await ask({
      op: "git.sync",
      proxy: { base, token: `agtgit1.${"a".repeat(40)}.${"b".repeat(43)}` },
      author: { name: "Dev", email: "dev@example.com" },
      repos: [{ repo: "acme/app", dir: "repos/acme/app", clone: true }],
      timeoutSeconds: 60,
    })) as MachineReplies["git.sync"];
    return reply.repos[0];
  };
  expect(await sync()).toMatchObject({ status: "cloned", branch: "main" });
  const file = path.join(folder, "repos", "acme", "app", "a.txt");
  expect(readFileSync(file, "utf8")).toBe("one\n");
  appendFileSync(path.join(source, "a.txt"), "two\n");
  git(source, "commit", "-qam", "two");
  git(source, "push", "-q", remote, "main");
  expect(await sync()).toMatchObject({ status: "updated" });
  expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
});
