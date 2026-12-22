// SPDX-License-Identifier: AGPL-3.0-or-later
// macOS integration regression, using an isolated profile, a synthetic diagram
// and mock ACP process. Drive only this test app's loopback DevTools endpoint.
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../",import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "DioSidecar-smoke-"));
const work = join(scratch,"work"), profile = join(scratch,"profile");
mkdirSync(profile); mkdirSync(work);
const fixture = join(root,"agent/test/fixture-acp.mjs");
const diagram = join(work,"并行编辑.drawio");
const page = id => `<diagram id="page-${id}" name="页面 ${id}"><mxGraphModel grid="1" page="1"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="same" value="原始 ${id}" vertex="1" parent="1" style="rounded=1;fillColor=#dae8fc;strokeColor=#6c8ebf;fontSize=16;"><mxGeometry x="100" y="140" width="150" height="60" as="geometry"/></mxCell><mxCell id="other" value="第二个 ${id}" vertex="1" parent="1" style="rounded=1;fillColor=#d5e8d4;strokeColor=#82b366;fontSize=15;"><mxGeometry x="340" y="140" width="150" height="60" as="geometry"/></mxCell></root></mxGraphModel></diagram>`;
writeFileSync(diagram,"<mxfile>"+page("A")+page("B")+"</mxfile>");
writeFileSync(join(profile,"drawio-agent-v3.json"),JSON.stringify({
  backend:"custom",customAgent:{command:process.execPath,args:[fixture],env:{},label:"Dio · 本地测试"},
  uiLanguage:"zh-Hans",chatFolder:work,mutationPolicy:"auto",welcome:true,welcomed:true,sidebarOpen:true,sidebarWidth:420
}));
// Legacy records are exercised with the actual in-app history picker.
const history = join(profile, "drawio-agent", "sessions");
mkdirSync(history,{recursive:true});
writeFileSync(join(history, "index.json"),JSON.stringify({sessions:[{id:"old",title:"旧版历史",backend:"custom",cwd:work,agentSessionId:"",updatedAt:1}]}));
writeFileSync(join(history, "old.jsonl"), Array.from({length:24}, (_,i)=>[
  {t:"user",id:"user"+i,text:"提问 "+i,chips:[]},{t:"turn_start",turn:"t"+i},{t:"text",turn:"t"+i,delta:"旧版回答 "+i+" 🔹"},{t:"turn_end",turn:"t"+i,stop:"end_turn"}
]).flat().map(e=>JSON.stringify(e)).join("\n")+"\n");
const app = resolve(process.argv[2] || join(root,"dist/mac-arm64/DioSidecar.app"));
const binary = join(app,"Contents/MacOS/DioSidecar");
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(binary, ["--user-data-dir="+profile,"--disable-update","--remote-debugging-address=127.0.0.1","--remote-debugging-port=0",diagram],
  {env,stdio:["ignore","pipe","pipe"]});
console.log("Isolated profile",scratch);
let errors="";
child.stderr.on("data", b=> {errors=(errors+String(b)).slice(-4500)});
child.stdout.on("data", b=> {if (String(b).includes("drawio-agent")) console.log(String(b).trim().slice(0,190))});
const until = async (check, label, timeout=14000) => {
  for(const start=Date.now();Date.now()-start<timeout;) {
    const result=await check();
    if(result) return result;
    if(child.exitCode!==null) throw Error("App exited "+child.exitCode);
    await delay(75);
  }
  throw new Error("Timeout "+label);
};
let seq=0, ws;
const pending = new Map();
function cmd(method,params={}) {
  const id=++seq;
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id); reject(Error("timeout "+method))},12000);
    pending.set(id, result=>{clearTimeout(timer); if(result.error)reject(Error(JSON.stringify(result.error))); else resolve(result.result)});
    ws.send(JSON.stringify({method,params,id}));
  });
}
async function run(expression) {
  const r=await cmd("Runtime.evaluate",{expression,awaitPromise:true,returnByValue:true,userGesture:true});
  if(r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);
  return r.result?.value;
}
const waitFor=(expression,name,timeout)=>until(()=>run(expression),name,timeout);
async function snap(name) {
  const {data}=await cmd("Page.captureScreenshot",{format:"png"});
  writeFileSync(join(scratch,name+".png"),Buffer.from(data,"base64"));
}
const records=()=>existsSync(join(work,"fixture.log")) ? readFileSync(join(work,"fixture.log"),"utf8").trim().split("\n").map(x=>JSON.parse(x)):[];
const go=code=>writeFileSync(join(work,"go-"+code),"ok");
const started=code=>until(()=>records().find(r=>r.code===code&&r.selected),"start "+code);
const finished=code=>until(()=>records().find(r=>r.completed===code),"end "+code);
const send=code=>run(`qa.send(${JSON.stringify("[QA-"+code+"]")})`);

try {
  const port=await until(()=>{
    const file=join(profile,"DevToolsActivePort");
    return existsSync(file)&&Number(readFileSync(file,"utf8").split("\n")[0]);
  },"debug port");
  const target=await until(async()=>{
    const list=await fetch("http://127.0.0.1:"+port+"/json/list").then(r=>r.json());
    return list.find(x=>x.type==="page" && x.url.startsWith("file:") && x.url.includes("index.html"));
  },"isolated canvas");
  ws=new WebSocket(target.webSocketDebuggerUrl);
  ws.onmessage=e=>{
    const msg=JSON.parse(e.data);
    if(msg.id){pending.get(msg.id)?.(msg); pending.delete(msg.id)}
    if(msg.method==="Runtime.exceptionThrown") console.error("renderer error",msg.params.exceptionDetails.exception?.description?.slice(0,600));
  };
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject});
  await cmd("Runtime.enable");
  await waitFor("!!document.getElementById('drawio-agent-surface')","plugin");
  const info=await run(`(async()=>{
    const info=await drawioAgent.rpc('system','about');
    if (info.workspace!==${JSON.stringify(work)}) throw Error('Not the temporary profile');
    window.qa={};
    Draw.loadPlugin(ui=>{qa.ui=ui; qa.graph=ui.editor.graph});
    qa.host=document.getElementById("drawio-agent-sidebar");
    qa.root=document.getElementById("drawio-agent-surface").shadowRoot;
    qa.get=sel=>qa.root.querySelector(sel);
    qa.all=sel=>Array.from(qa.root.querySelectorAll(sel));
    qa.xml=()=>qa.ui.getFileData(true,false,false,null,true,false,null,false,null,true);
    qa.labels=()=>Array.from(new DOMParser().parseFromString(qa.xml(),"application/xml").querySelectorAll("diagram")).map(page=>Array.from(page.querySelectorAll("[value]")).map(c=>c.getAttribute("value")));
    qa.policy=mutationPolicy=>window.drawioAgent.rpc("settings","set",{mutationPolicy}).then(()=>true);
    qa.cell=(id="same")=>qa.graph.getModel().getCell(id);
    qa.select=(id="same")=>qa.graph.setSelectionCell(qa.cell(id));
    qa.goto=i=>qa.ui.selectPage(qa.ui.pages[i]);
    qa.tab=i=>qa.all(".dtab__select")[i].click();
    qa.newChat=()=>qa.all(".hd .iconbtn")[1].click();
    qa.toggle=()=>qa.ui.actions.get('toggleDrawioAgent').funct();
    qa.input=text=>{
      const ta=qa.get("textarea");ta.value=text;ta.dispatchEvent(new InputEvent("input",{bubbles:true,data:text}));
    };
    qa.send=text=>{qa.input(text);qa.get("button.send").click()};
    qa.idle=()=>!qa.get('[data-state="running"],[data-state="approval"],.send--stop');
    qa.state=()=>({page:qa.ui.currentPage?.getName(),label:qa.cell()?.value,selection:qa.graph.getSelectionCells().map(c=>c.id),
      tabs:qa.all(".dtab").map(t=>[t.innerText,t.dataset.state]), draft:qa.get("textarea")?.value, errors:qa.get(".dnote--error")?.innerText,
      undo:qa.ui.editor.undoManager.indexOfNextAdd});
    return info;
  })()`);
  console.log("Loaded",info.version);
  await waitFor(`qa.ui?.pages?.length===2 && qa.cell()?.value==="原始 A" && !!qa.get("textarea")`,"two-page fixture");
  await run("qa.select()");
  await waitFor(`qa.get(".chips")?.textContent?.includes("原始 A") || qa.root.textContent.includes("原始 A")`,"selection");
  console.log("Before",await run("qa.state()"));
  await snap("ready");
  await send("A");
  await started("A");
  await send("supplement");
  await until(()=>records().some(x=>x.steer),"supplement ack");
  await run('qa.input("草稿 A");qa.goto(1);qa.select();qa.newChat()');
  await send("B");
  await started("B");
  await run('qa.input("草稿 B");qa.tab(0)');
  assert.equal(await run('qa.get("textarea").value'),"草稿 A");
  await run('qa.tab(1);qa.select("other")');
  assert.equal(await run('qa.get("textarea").value'),"草稿 B");
  await delay(240);await snap("parallel");
  await run("qa.toggle()");
  go("A"); await finished("A");
  go("B"); await finished("B");
  await run("qa.toggle()");
  await waitFor("qa.idle()","tasks idle");
  const after=await run("qa.state()");
  console.log("Concurrent",after);
  assert.equal(after.page,"页面 B");assert.equal(after.label,"完成 B");
  assert.deepEqual(after.selection,["other"]);assert.equal(after.draft,"草稿 B");
  await delay(320);
  await snap("complete");
  assert.deepEqual(await run("qa.labels()"),[["完成 A","第二个 A"],["完成 B","第二个 B"]]);
  await run("qa.ui.editor.undoManager.undo()");
  assert.equal(await run("qa.cell().value"),"原始 B");
  await run("qa.ui.editor.undoManager.undo()");
  assert.equal(await run("qa.cell().value"),"原始 B");
  assert.deepEqual(await run("qa.labels()"),[["原始 A","第二个 A"],["原始 B","第二个 B"]]);
  await run("qa.ui.editor.undoManager.redo();qa.ui.editor.undoManager.redo();qa.goto(0)");
  assert.equal(await run("qa.cell().value"),"完成 A");
  console.log("PASS parallel MCP, steering, independent drafts, hidden, original selection, undo/redo");
  // A manual movement is independent of the label. A competing rename must win.
  await run("qa.tab(0);qa.select()");
  await send("move");await started("move");
  await run("qa.graph.moveCells([qa.cell()],27,0);true");
  go("move");await finished("move");
  await waitFor("qa.idle()","move idle");
  assert.equal(await run("qa.cell().geometry.x"),127);
  assert.equal(await run("qa.cell().value"),"完成 move");
  await send("conflict");await started("conflict");
  await run('qa.graph.cellLabelChanged(qa.cell(),"手动输入",false)');
  go("conflict");await until(()=>records().some(r=>r.code==="conflict"&&r.error),"conflict refusal");
  await waitFor("qa.idle()","conflict idle");
  assert.equal(await run("qa.cell().value"),"手动输入");
  console.log("PASS independent movement, refusal on same-field conflict, actual serialized document");
  // Approval in a different conversation must not be resolved by a click here.
  await run('qa.policy("confirm-all")');
  await run('qa.select("other")');
  await send("allow");await started("allow");
  await run('qa.goto(1);qa.tab(1);qa.select("other")');
  await send("reject");await started("reject");
  go("allow");go("reject");
  await waitFor('qa.all(".dtab[data-state=approval]").length===2',"two approvals");
  await delay(350); await snap("approvals");
  await run('qa.get(".perm__opts .btn--quiet-danger").click()');
  await until(()=>records().some(r=>r.code==="reject"&&r.error),"second tab rejected");
  await run('qa.tab(0);qa.get(".perm__opts .btn--solid").click()');
  await finished("allow");await waitFor("qa.idle()","approved idle");
  assert.deepEqual(await run("qa.labels()"),[["手动输入","完成 allow"],["完成 B","第二个 B"]]);
  await run('qa.policy("auto")');
  console.log("PASS interleaved allow + deny with colliding permission ids");
  // A follow-up for a different page must be a separate turn and retain that page.
  await run('qa.select()');
  await send("queue1");await started("queue1");
  await run("qa.goto(0);qa.select()");
  await send("queue2");
  await waitFor("qa.all('.dnote').length>1","queue");
  await run('qa.goto(1);qa.select("other")');
  go("queue1");await finished("queue1");
  const queued=await started("queue2");
  assert.equal(queued.page,"页面 A");
  go("queue2");await finished("queue2");
  await waitFor("qa.idle()","queue idle");
  assert.deepEqual(await run("qa.labels()"),[["完成 queue2","完成 allow"],["完成 queue1","第二个 B"]]);
  console.log("PASS queued follow-up uses page and selection captured on send");
  await run("qa.select()");
  await send("insertA");await started("insertA");
  await run('qa.goto(0);qa.select("other")');
  const top=await run("qa.ui.editor.undoManager.indexOfNextAdd");
  go("insertA");await finished("insertA");await waitFor("qa.idle()","insert idle");
  assert.equal(await run("qa.ui.editor.undoManager.indexOfNextAdd"),top+1);
  assert.equal(await run("qa.labels()[1].includes('inserted')"),true);
  assert.deepEqual((await run("qa.state()")).selection,["other"]);
  await run("qa.ui.editor.undoManager.undo()");
  assert.equal(await run("qa.labels()[1].includes('inserted')"),false);
  await run("qa.ui.editor.undoManager.redo()");
  assert.equal(await run("qa.labels()[1].includes('inserted')"),true);
  console.log("PASS background XML insertion and one-step native undo/redo");
  await send("long");await finished("long");await waitFor("qa.idle()","long answer");
  await run('qa.get(".feed").scrollTop=139');
  await delay(150);
  const scroll=await run('qa.get(".feed").scrollTop');
  await run("qa.tab(1);qa.tab(0)");
  await delay(200);
  const restored = await run('qa.get(".feed").scrollTop');
  console.log("scroll before/after", scroll, restored);
  assert.ok(scroll>100 && Math.abs(restored-scroll)<3,"tab scroll restoration");
  await run('qa.all(".hd .iconbtn")[2].click()');
  await waitFor('qa.all(".hrow__main").some(b=>b.textContent.includes("旧版历史"))',"history list");
  await run('qa.all(".hrow__main").find(b=>b.textContent.includes("旧版历史")).click()');
  await waitFor('qa.get(".feed").textContent.includes("旧版回答 23") && !qa.get(".earlier").hidden',"legacy");
  assert.equal(await run('qa.all(".msg--assistant").length'),10);
  await run("qa.get('.earlier').click()");
  await waitFor('qa.all(".msg--assistant").length===20',"load previous");
  await run("qa.get('.earlier').click()");
  await waitFor('qa.all(".msg--assistant").length===24 && qa.get(".earlier").hidden',"oldest");
  console.log("PASS scroll memory, backwards pagination of real legacy records");
  const width = await run("qa.host.offsetWidth");
  await run(`document.getElementById('drawio-agent-resize').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))`);
  await waitFor("qa.host.offsetWidth==="+(width+20),"resize");
  assert.equal(await run(`drawioAgent.rpc("settings","get").then(x=>x.sidebarWidth)`),width+20);
  await run(`document.getElementById('drawio-agent-resize').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await waitFor("qa.host.offsetWidth===420","reset width");
  assert.equal(await run(`qa.ui.keyHandler.isEnabledForEvent({ composedPath:()=>[qa.get('textarea'),qa.host], target:qa.get('textarea') })`),false);
  console.log("PASS sidebar resize and keyboard isolation");

  await run("qa.tab(1);qa.goto(1);qa.select()");
  await send("stop");await started("stop");
  await run('qa.get("button.send--stop").click()');
  await waitFor("qa.idle()","stopped");
  go("stop");
  await delay(230);
  assert.equal(await run("qa.cell().value"),"完成 queue1");
  assert.equal(records().some(r=>r.completed==="stop"),false);
  console.log("PASS stop the selected conversation");
  await run(`qa.graph.insertEdge(qa.graph.getDefaultParent(),"edge-under-test","",qa.cell(),qa.cell("other"));qa.select();true`);
  const labelsWithEdge = await run("qa.labels()[1]");
  await send("deleteKeep");await started("deleteKeep");
  await run('qa.goto(0);qa.select("other")');
  go("deleteKeep");await finished("deleteKeep");await waitFor("qa.idle()","offscreen delete");
  assert.deepEqual((await run("qa.state()")).selection,["other"]);
  await run("qa.goto(1)");
  assert.equal(await run("!!qa.cell()"),false);
  assert.equal(await run("qa.cell('edge-under-test')?.target?.id"),"other");
  await run("qa.ui.editor.undoManager.undo();qa.ui.editor.undoManager.undo()");
  assert.deepEqual(await run("qa.labels()[1]"),labelsWithEdge);
  console.log("PASS offscreen deletion preserves the connected edge and native undo");
} catch(e) {
  console.error("FAIL",e.message,errors.slice(-1100));
  if (ws?.readyState===1) {
    console.error("Live",await run('window.qa?.state?.()').catch(()=>null));
    console.error("UI",await run('window.qa?.root?.querySelector(".zmc")?.innerText?.slice(-800)').catch(()=>null));
    await snap("failed").catch(()=>{});
  }
  console.error("ACP",records().slice(-8));
  process.exitCode=1;
} finally {
  if(ws?.readyState===1) {
    await run("if(window.qa?.ui) qa.ui.editor.setModified(false)").catch(()=>{});
    ws.close();
  }
  if(child.exitCode===null) child.kill("SIGTERM");
  await Promise.race([new Promise(r=>child.once("exit",r)),delay(1800)]);
  if(child.exitCode===null && child.signalCode===null) child.kill("SIGKILL");
}
