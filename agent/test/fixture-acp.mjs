// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic ACP peer for the packaged-app regression. No model or network service.
import { createInterface } from "node:readline";
import { existsSync, appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let sid = "identical-agent-id"; // Deliberate collision between independent processes.
let canvas, cancelled = false;
function emit(data) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n"); }
const update = obj => emit({ method: "session/update", params: { sessionId: sid, update: obj } });
const text = t => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
const log = value => appendFileSync("fixture.log", JSON.stringify(value) + "\n");
async function tool(name, args) {
  const output = await canvas.callTool({ name, arguments: args });
  const raw = output.content.find(c => c.type === "text")?.text;
  if (output.isError) throw new Error(raw);
  return JSON.parse(raw);
}
async function handle({id, method, params:p}) {
  const success = result => emit({id, result});
  if (method === "initialize") return success({protocolVersion:1, agentCapabilities:{loadSession:true}, _meta:{ steering:{supported:true} }});
  if (method === "session/new" || method === "session/load") {
    sid = p.sessionId ?? sid;
    const server = p.mcpServers?.find(s => s.name === "drawio-canvas");
    if (server) {
      canvas = new Client({ name:"sidebar-test", version:"1" });
      const transport = new StdioClientTransport({ command:server.command, args:server.args,
        env:Object.fromEntries(server.env.map(e => [e.name, e.value])) });
      await canvas.connect(transport);
    }
    return success({sessionId:sid});
  }
  if (method === "session/cancel") { cancelled = true; return; }
  if (method === "_session/steering") { log({steer:true}); return success({outcome:"injected"}); }
  if (method !== "session/prompt") { if (id != null) success({}); return; }
  const prompt = p.prompt[0].text;
  const code = prompt.match(/\[QA-([A-Za-z0-9]+)\]/)?.[1] ?? "simple";
  cancelled = false;
  update({ sessionUpdate:"session_info_update", title:"画布任务 " + code });
  try {
    const summary = await tool("get_diagram_summary", {});
    log({code, page:summary.page.name, selected:summary.selection.cells.map(c=>c.id)});
    text("已读取 **" + summary.page.name + "**。\n\n");
    if (code === "long") {
      for (let i=1;i<=50;i++) { text(i + ". 对照第 " + i + " 个节点的布局和连线。\n"); await delay(8); }
    } else if (code !== "simple") {
      for (let i=0;!cancelled && !existsSync("go-"+code) && i<600;i++) await delay(50);
      if (cancelled) return success({stopReason:"cancelled"});
      if (!existsSync("go-"+code)) throw Error("test gate expired");
      const current = await tool("get_diagram_summary",{});
      const selected = current.selection.cells[0]?.id ?? "same";
      const before = await tool("get_cells_detail",{cellIds:[selected]});
      log({code, actual:current.page.name, selected, prior:before[0]?.value});
      const name = code.startsWith("insert") ? "insert_xml" : code.startsWith("delete") ? "delete_cells" : "update_cells";
      const args = name === "insert_xml" ? {xml:'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="new" value="inserted" vertex="1" parent="1"><mxGeometry x="0" y="0" width="120" height="40" as="geometry"/></mxCell></root></mxGraphModel>'}
        : name === "delete_cells" ? {cellIds:[selected], includeEdges:code !== "deleteKeep"} : {updates:[{id:selected,label:"完成 "+code}]};
      update({sessionUpdate:"tool_call",toolCallId:"op",name,kind:"edit",title:"更新画布",rawInput:args,status:"in_progress"});
      const rec = await tool(name,args);
      update({sessionUpdate:"tool_call_update",toolCallId:"op",status:"completed"});
      text(rec.summary);
    }
    text("\n\n已完成 "+code);
    log({completed:code});
  } catch (err) {
    log({error:err.message,code});
    update({sessionUpdate:"tool_call_update",toolCallId:"op",status:"failed"});
    text("拦截 "+code+" "+err.message);
  }
  success({stopReason:cancelled ? "cancelled":"end_turn"});
}
const rl = createInterface({input:process.stdin});
rl.on("line", line => {
  const req = JSON.parse(line);
  handle(req).catch(e => emit({id:req.id, error:{code:-32000,message:e.message}}));
});
rl.on("close", async () => { await canvas?.close(); process.exit(0); });
