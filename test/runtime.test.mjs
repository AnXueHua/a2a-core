import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {components, stageRuntime, startOwnedServer} from "../src/codex-runtime.mjs";
import {lifecycle} from "../src/codex-lifecycle.mjs";
import {createServer} from "node:net";
import {once} from "node:events";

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

test("managed endpoints reject unrelated listeners and never terminate them", async t => {
  const server = createServer().listen(0,"127.0.0.1");
  t.after(() => server.close());
  await once(server,"listening");
  let disposed = false;
  await assert.rejects(startOwnedServer(new URL("ws://127.0.0.1:"+server.address().port),
    {dispose(){disposed=true;}}, "", new AbortController().signal,console), {code:"EADDRINUSE"});
  assert.ok(disposed && server.listening);
});

test("updates wait for active work, guard independent Desktop turns, then close viewer before backend", async () => {
  const events = [];
  let busy = true, safe = false, running = false;
  const life = lifecycle({busy:()=>busy, remoteIdle:async()=>safe, logger:console, idleMs:300000, intervalMs:5,
    release:async()=>events.push("stop"), graceMs:0,
    viewer:{launchViewer:async()=>{running=true;events.push("launch");return {pid:77};},
      isViewerRunning:pid=>pid===77 && running, requestViewerClose:async()=>events.push("request"),
      forceCloseViewer:pid=>{assert.equal(pid,77);running=false;events.push("force");}}});
  life.touch();
  await Promise.all([life.show("url"),life.show("url")]);
  life.update();
  await delay(25);
  busy=false;
  await delay(25);
  assert.deepEqual(events,["launch"]);
  safe=true;
  await delay(55);
  assert.deepEqual(events,["launch","request","force","stop"]);
});

test("leases span RPC gaps; idle retirement and changed builds do not wait for another task",async()=>{
  let stops=0, binary="old";
  const life=lifecycle({busy:()=>false,logger:console, idleMs:20, intervalMs:5,
    running:()=>binary, latest:()=>"new", release:async()=>{stops++;binary=null;}});
  await life.enter(true);
  assert.equal(stops,1);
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

test("a Desktop turn appearing during graceful close prevents forced termination",async()=>{
  let safe=true,forced=false,stopped=false;
  const life=lifecycle({busy:()=>false,remoteIdle:async()=>safe,logger:console,idleMs:300000,
    release:async()=>{stopped=true;},graceMs:0,viewer:{
      isViewerRunning:()=>true,requestViewerClose:async()=>{safe=false;},forceCloseViewer:()=>{forced=true;},
    }});
  await life.shutdown();
  assert.equal(forced,false);
  assert.equal(stopped,false);
});
