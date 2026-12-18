import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {components, stageRuntime} from "../src/codex-runtime.mjs";
import {lifecycle} from "../src/codex-lifecycle.mjs";

test("Desktop cleanup cannot truncate staged runtime; incomplete builds fail closed", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-bundle-"));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  const dir = path.join(root,"OpenAI","Codex","bin","0123456789abcdef");
  fs.mkdirSync(dir,{recursive:true});
  for (const name of components) fs.writeFileSync(path.join(dir,name),name);
  const exe = path.join(dir,"codex.exe");
  const snapshot = stageRuntime(exe,root);
  fs.unlinkSync(path.join(dir,components[1]));
  assert.throws(() => stageRuntime(exe,root), /Incomplete/);
  for (const name of components) assert.equal(fs.readFileSync(path.join(path.dirname(snapshot.exe),name),"utf8"),name);
  snapshot.dispose();
  assert.equal(fs.existsSync(snapshot.exe),false);
});

test("updates wait for active work and release once idle", async () => {
  let busy = true, running = "old", releases = 0;
  const life = lifecycle({idleMs:20, busy:()=>busy, running:()=>running,
    release(){running=null;releases++;}});
  life.update();
  await delay(45);
  assert.equal(releases,0);
  busy=false;
  await delay(60);
  assert.equal(releases,1);
});

test("leases span RPC gaps; idle retirement and changed builds do not wait for another task",async()=>{
  let stops=0, binary="old";
  const life=lifecycle({busy:()=>false,logger:console, idleMs:20, intervalMs:5,
    running:()=>binary, latest:()=>"new", release:async()=>{stops++;binary=null;}});
  await life.enter(true);
  assert.equal(stops,1);
  binary="new";
  await delay(40);
  assert.equal(stops,1);
  life.leave();
  await delay(65);
  assert.equal(stops,2);
});

test("fresh Desktop update events retire an idle runtime without consuming historic log entries", {skip:process.platform!=="win32"}, async t => {
  const {watchUpdates} = await import("../src/codex-runtime.mjs");
  const previous=process.env.LOCALAPPDATA;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"a2a-update-"));
  process.env.LOCALAPPDATA=root;
  const dir=path.join(root,"Codex","Logs");
  fs.mkdirSync(dir,{recursive:true});
  const log=path.join(dir,"desktop.log");
  fs.writeFileSync(log,"2020-01-01T00:00:00.000Z info [windows-updater] Windows update preparation outcome=ready\n");
  let updates=0;
  const close=watchUpdates(()=>updates++);
  t.after(()=>{close();process.env.LOCALAPPDATA=previous;fs.rmSync(root,{recursive:true,force:true});});
  fs.appendFileSync(log,"unrelated\n");
  await delay(100);
  assert.equal(updates,0);
  fs.appendFileSync(log,new Date().toISOString()+" info [windows-updater] Windows update preparation outcome=ready\n");
  for(let i=0;i<40 && !updates;i++) await delay(50);
  assert.ok(updates);
});
