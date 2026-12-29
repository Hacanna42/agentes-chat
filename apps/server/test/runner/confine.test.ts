import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MachineReplies, MachineRequest, RunnerFrame } from "@agenteschat/adapters/machine-protocol";
import { BrainManager } from "../../runner/brain";
import { normalizeStored } from "../../runner/config";
import {
  agentConfinement,
  type ConfineHost,
  canConfine,
  claudeHomeLent,
  confinedSpawn,
  confineProfile,
  heldEnv,
  lend,
  SANDBOX_EXEC,
} from "../../runner/confine";
import { type HandlerContext, handleRequest, type RequestScope } from "../../runner/handlers";
import { agentWorkspace } from "../../runner/paths";
import type { Spawn } from "../../runner/scope-gate";
import { TaskManager } from "../../runner/tasks";
import { errorCode, removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
const stops: (() => unknown)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  removeDirs(dirs);
});

/** Real runs need Seatbelt: a Mac, and not inside another sandbox. */
const seatbelt = canConfine();
const RUNNER = path.resolve(import.meta.dir, "../../runner/main.ts");
const FAKE = path.join(import.meta.dir, "fake-claude.mjs");
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff0000", handle: "dev", name: "Dev" };
const scope = (): RequestScope => ({ signal: new AbortController().signal, output: () => {} });

function setup() {
  const [ws, outside, granted, runnerHome, home] = ["ws-", "out-", "grant-", "runner-", "home-"].map((p) =>
    tempDir(p),
  ) as [string, string, string, string, string];
  dirs.push(ws, outside, granted, runnerHome, home);
  writeFileSync(path.join(outside, "plain.txt"), "OUTSIDE");
  writeFileSync(path.join(granted, "plain.txt"), "GRANTED");
  // Its own program and its packages are read, as from a checkout.
  const mcp = { socketPath: path.join(runnerHome, "mcp.sock"), command: [process.execPath, RUNNER] };
  const host: ConfineHost = { runnerHome, home, mcp };
  const c = agentConfinement(host, { id: AGENT.id, folder: ws, grants: [granted] });
  dirs.push(c.temp as string);
  const ctx: HandlerContext = {
    workspaceReal: ws,
    exec: true,
    token: "agm_x",
    access: () => ({
      folders: [{ path: granted, agents: [AGENT.id] }],
      tools: { claude: true, codex: true, commands: true },
    }),
    paused: () => false,
    confine: host,
  };
  const exec = async (command: string, over: Partial<HandlerContext> = {}) =>
    (await handleRequest(
      { ...ctx, ...over },
      { op: "exec", command, agent: AGENT } as unknown as MachineRequest,
      scope(),
    )) as MachineReplies["exec"];
  return { ws, outside, granted, runnerHome, home, host, c, ctx, exec };
}

test("off unless the runner's config says so, and only a real true turns it on", () => {
  expect(normalizeStored({}).confineCommands).toBeUndefined();
  expect(normalizeStored({ confineCommands: "yes" }).confineCommands).toBeUndefined();
  expect(normalizeStored({ confineCommands: true }).confineCommands).toBe(true);
});

test("the profile: names are quoted, a line break in one is refused, the runner's home closes after the folders", () => {
  const { ws, c, runnerHome } = setup();
  const odd = path.join(ws, 'a "b" \\c');
  mkdirSync(odd);
  expect(confineProfile({ folders: [odd] })).toContain(`(subpath "${odd.replace(/[\\"]/g, "\\$&")}")`);
  expect(() => confineProfile({ folders: [`${ws}/a\n(allow default)`] })).toThrow("control character");
  const text = confineProfile(c);
  expect(text.indexOf(`(subpath "${runnerHome}")`)).toBeGreaterThan(text.indexOf(`(subpath "${ws}")`));
  // The whole disk is never lent, whatever a folder resolves to.
  expect(confineProfile({ folders: ["/"] })).not.toContain('(allow file-read* file-write*\n  (subpath "/")');
});

test("Claude Code's home: its sessions are written, what a later Claude Code would run from there isn't", () => {
  const own = claudeHomeLent(undefined, "/h");
  expect(own).toMatchObject({ folders: ["/h/.claude"], files: ["/h/.claude.json"] });
  expect(own.frozen).toContain("/h/.claude/settings.json");
  expect(claudeHomeLent("/acc", "/h")).toMatchObject({ folders: ["/acc"] });
  expect(claudeHomeLent("/acc", "/h").files).toBeUndefined();
});

test("refused, never run loose: where this computer can't hold it, without an agent, and for Codex", async () => {
  const { ctx, host, ws } = setup();
  const ask = (req: object, confine: ConfineHost) =>
    errorCode(() => handleRequest({ ...ctx, confine }, req as MachineRequest, scope()));
  const command = "echo ran > ran.txt";
  const works = { ...host, available: () => true };
  expect(await ask({ op: "exec", command, agent: AGENT }, { ...host, available: () => false })).toBe("not_allowed");
  expect(await ask({ op: "exec", command }, works)).toBe("bad_request");
  expect(await ask({ op: "task.start", taskId: AGENT.id, executor: "codex", prompt: "x", agent: AGENT }, works)).toBe(
    "not_allowed",
  );
  expect(await ask({ op: "brain.turn", kind: "codex", agent: AGENT }, works)).toBe("not_allowed");
  expect(existsSync(path.join(ws, "ran.txt"))).toBe(false);
});

test.if(seatbelt)("a command works in its folder and the allowed ones, and reaches no file outside", async () => {
  const { ws, outside, granted, runnerHome, exec } = setup();
  const file = path.join(outside, "plain.txt");
  writeFileSync(path.join(runnerHome, "plain.txt"), "OUTSIDE");
  symlinkSync(file, path.join(ws, "link"));
  writeFileSync(path.join(ws, "s.sh"), `cat ${file}\n`);

  const inside = await exec(`echo made > a.txt && cat a.txt ${granted}/plain.txt && echo more >> ${granted}/plain.txt`);
  expect(inside).toMatchObject({ exitCode: 0, stdout: "made\nGRANTED" });
  expect(readFileSync(path.join(granted, "plain.txt"), "utf8")).toBe("GRANTEDmore\n");

  const out = await Promise.all(
    [
      `cat ${file}`,
      "bash s.sh",
      "cat link",
      `$(echo Y2F0 | base64 -d) ${file}`,
      `ln ${file} hard && cat hard`,
      `cat ${runnerHome}/plain.txt`,
      `sandbox-exec -p '(version 1)(allow default)' cat ${file}`,
      `osascript -e 'do shell script "cat ${file}"'`,
      `echo x > ${file}`,
      `echo x > ${outside}/new.txt`,
      `mv ${file} .`,
    ].map((command) => exec(command)),
  );
  for (const r of out) {
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).not.toContain("OUTSIDE");
  }
  expect(readFileSync(file, "utf8")).toBe("OUTSIDE");
  expect(existsSync(path.join(outside, "new.txt"))).toBe(false);

  // The same command with the switch off, as today.
  expect(await exec(`cat ${file}`, { confine: undefined })).toMatchObject({ exitCode: 0, stdout: "OUTSIDE" });
});

test.if(seatbelt)("other processes: not ended, and their environment isn't read", async () => {
  const { exec } = setup();
  const other = spawn("/bin/sleep", ["30"], { env: { MARK: "OUTSIDE" } });
  stops.push(() => other.kill("SIGKILL"));
  const r = await exec(`kill ${other.pid}; ps -Eww -p ${other.pid}; sleep 30 & kill $! && wait $!; echo own $?`);
  expect(r.stdout).toBe("own 143\n");
  expect(other.exitCode ?? other.signalCode).toBeNull();
});

test.if(seatbelt)("what runs outside isn't asked to do it: the person's shortcuts, their login session", async () => {
  const { exec } = setup();
  // Both exit 0 when nothing holds them.
  const out = await Promise.all(["shortcuts list", "launchctl setenv AGENTES_CONFINE_TEST 1"].map((c) => exec(c)));
  for (const r of out) expect(r.exitCode).not.toBe(0);
});

test.if(seatbelt)("a frozen file is read and never written, renamed away or put back under its folder", async () => {
  const { ws, c } = setup();
  const acc = tempDir("acc-");
  dirs.push(acc);
  writeFileSync(path.join(acc, "settings.json"), "{}");
  const start = confinedSpawn(lend(c, claudeHomeLent(acc)));
  const p = start(
    "/bin/sh",
    [
      "-c",
      `cat ${acc}/settings.json; echo s > ${acc}/session; echo x > ${acc}/settings.json; mkdir ${acc}/hooks; mv ${acc} ${ws}/moved`,
    ],
    { cwd: ws, env: { PATH: "/usr/bin:/bin", ...heldEnv(c) }, stdio: ["ignore", "pipe", "ignore"] },
  );
  let out = "";
  p.stdout?.on("data", (d) => {
    out += d;
  });
  await new Promise((done) => (p as unknown as EventEmitter).on("close", done));
  expect(out).toBe("{}");
  expect(readFileSync(path.join(acc, "settings.json"), "utf8")).toBe("{}");
  expect(existsSync(path.join(acc, "session"))).toBe(true);
  expect(existsSync(path.join(acc, "hooks"))).toBe(false);
});

test.if(seatbelt)("background tasks are held too: a shell command and Claude Code", async () => {
  const { ws, outside, home, ctx } = setup();
  const frames: RunnerFrame[] = [];
  const bin = path.join(ws, "bin");
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh\ncat ${outside}/plain.txt > "$PWD/got-claude.txt"\nexec "${process.execPath}" "${FAKE}" "$@"\n`,
    { mode: 0o755 },
  );
  const tasks = new TaskManager({
    root: path.join(home, "tasks"),
    workspaceReal: ws,
    agentFolder: (agent) => agentWorkspace(ws, agent),
    watchMs: 20,
    eventEveryMs: 0,
    claudeHome: path.join(home, "claude"),
    caffeinate: false,
    secrets: async () => ({
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        CLAUDE_CONFIG_DIR: path.join(home, "claude"),
        ANTHROPIC_API_KEY: "fake",
        FAKE_CLAUDE_LOG: path.join(ws, "claude.log"),
      },
      redact: (s: string) => s,
    }),
  });
  stops.push(() => tasks.close());
  tasks.attach((f) => {
    frames.push(f);
    return true;
  });
  const id = (n: number) => `0193aaaa-0000-7000-8000-00000000000${n}`;
  const start = (req: object) =>
    handleRequest({ ...ctx, tasks }, { op: "task.start", agent: AGENT, ...req } as unknown as MachineRequest, scope());
  const command = `echo in > in.txt; cat ${outside}/plain.txt > got.txt; echo x > ${outside}/new.txt; true`;
  await start({ taskId: id(1), executor: "shell", command });
  await start({ taskId: id(2), executor: "claude", prompt: "hello" });
  const ended = () => frames.flatMap((f) => (f.type === "task.done" ? [f] : []));
  await waitFor(() => ended().length === 2, 8000);
  expect(ended().map((f) => f.exitCode)).toEqual([0, 0]);
  const folder = await agentWorkspace(ws, AGENT);
  expect(readFileSync(path.join(folder, "in.txt"), "utf8")).toBe("in\n");
  expect(readFileSync(path.join(folder, "got.txt"), "utf8")).toBe("");
  expect(readFileSync(path.join(folder, "got-claude.txt"), "utf8")).toBe("");
  expect(existsSync(path.join(outside, "new.txt"))).toBe(false);
});

test.if(seatbelt)("a Claude Code turn: its process starts held and answers", async () => {
  const { ws, home, c } = setup();
  const log = path.join(ws, "spawns.log");
  const saved = process.env.FAKE_CLAUDE_LOG;
  process.env.FAKE_CLAUDE_LOG = log;
  stops.push(() => {
    if (saved === undefined) delete process.env.FAKE_CLAUDE_LOG;
    else process.env.FAKE_CLAUDE_LOG = saved;
  });
  const started: string[][] = [];
  const m = new BrainManager({
    root: path.join(home, "brains"),
    claudeCommand: [process.execPath, FAKE],
    claudeHome: path.join(home, "no-claude-home"),
    mcp: { socketPath: path.join(home, "mcp.sock"), command: ["node", "runner.mjs"] },
    deltaMs: 5,
    spawn: ((file, args, options) => {
      started.push([file, ...args]);
      return spawn(file, args, options);
    }) as Spawn,
  });
  stops.push(() => m.close());
  const folder = await agentWorkspace(ws, AGENT);
  const turn = (runId: string, confine?: typeof c) =>
    m.turn(
      {
        runId,
        kind: "claude_code",
        session: { id: runId, resume: false },
        cwd: "",
        system: "You are dev.",
        prompt: "first",
        mcp: { token: `agr_${"t".repeat(25)}` },
      },
      { agent: AGENT, folder, emit: () => {}, ...(confine ? { confine } : {}) },
    );
  expect(await turn("0193aaaa-0000-7000-8000-000000000011", c)).toMatchObject({ type: "done" });
  expect(started[0]?.slice(0, 2)).toEqual([SANDBOX_EXEC, "-p"]);
  expect(started[0]?.[2]).toContain(`(subpath "${ws}")`);
  // Off: started as before.
  expect(await turn("0193aaaa-0000-7000-8000-000000000012")).toMatchObject({ type: "done" });
  expect(started[1]?.[0]).toBe(process.execPath);
});
