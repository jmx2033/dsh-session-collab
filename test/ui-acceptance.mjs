import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const pluginDir = fileURLToPath(new URL('..', import.meta.url))
const artifacts = path.join(pluginDir, 'test/ui-product-artifacts')
const assets = process.env.DSH_UI_ASSETS || 'D:/DeepSeek Harness/resources/app/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets'
const edge = process.env.DSH_UI_EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
await fs.mkdir(artifacts, { recursive: true })
let runtime
let source
if (process.env.DSH_UI_REACT_DIR) {
  const dir = process.env.DSH_UI_REACT_DIR
  source = dir
  const chunkNames = ['client.rolldown-runtime.js', 'client.react.js', 'client.react-dom.js', 'client.react-dom-client.js', 'client.react-jsx-runtime.js']
  const chunks = (await Promise.all(chunkNames.map(name => fs.readFile(path.join(dir, name), 'utf8')))).join('\n')
  runtime = `(function(){
    const records = new Map(), cache = new Map()
    window.__ModuleLoader__ = { load(record) { records.set(record.chunk || record.id, record) } }
${chunks}
    function load(name) {
      if (cache.has(name)) return cache.get(name).exports
      const record = records.get(name)
      if (!record) throw new Error('missing host React chunk ' + name)
      const module = { exports: {} }
      cache.set(name, module)
      const result = record.factory(spec => load(String(spec).replace(/^\\.\\//, '')))
      if (result !== undefined) module.exports = result
      return module.exports
    }
    const React = load('client.react.js')
    window.__UI_REACT__ = React
    window.__UI_REACT_DOM__ = Object.assign({}, load('client.react-dom-client.js'), load('client.react-dom.js'))
  })()`
} else {
  const files = await fs.readdir(assets)
  const entryName = files.find(name => /^index-.*\.js$/.test(name))
  assert.ok(entryName, 'installed host frontend entry exists')
  const entry = await fs.readFile(path.join(assets, entryName), 'utf8')
  source = path.join(assets, entryName)
  // Retain the host's compiled React modules verbatim, without running its application bootstrap.
  const helperStart = entry.indexOf('function Qu(')
  const helperEnd = entry.indexOf('(function(){', helperStart)
  const reactStart = entry.indexOf('function qa(')
  const reactEnd = entry.indexOf('function gS(', reactStart)
  assert.ok(helperStart >= 0 && helperEnd > helperStart && reactStart > 0 && reactEnd > reactStart, 'host React module boundaries are unchanged')
  runtime = `${entry.slice(helperStart, helperEnd)}\n${entry.slice(reactStart, reactEnd)}\nwindow.__UI_REACT__=x;window.__UI_REACT_DOM__=M9;`
}
const client = await fs.readFile(path.join(pluginDir, 'client.js'), 'utf8')
const css = await fs.readFile(path.join(pluginDir, 'client.css'), 'utf8')
const script = text => text.replaceAll('</script', '<\\/script')
const bootstrap = `
const React=window.__UI_REACT__, ReactDOM=window.__UI_REACT_DOM__;
const h=React.createElement;
const settings={reviewProvider:'sample-local',reviewModel:'sample-review',routePool:[],defaultWorkspace:'D:\\\\code_review',smartWorkspace:true,maxConcurrent:0,archiveConcurrency:1,pollIntervalMs:5000,reviewPreset:'dsh-stack',defaultView:'tasks',showStats:true,moveCompletedToHistory:false,moveCancelledToHistory:false,autoArchiveEnabled:true,workspacePolicies:{'sample-workspace-main':{enabled:false,proactivity:'high',maxAutoCollabPerTask:2}},temporaryArchiveMinutes:30,reusedArchiveHours:24,pinnedCollaborations:[],historyRetentionDays:0};
const providers=[{id:'sample-local',name:'样本供应商 A',models:[{id:'sample-review',name:'样本审查模型'}]},{id:'sample-second',name:'样本供应商 B',models:[{id:'sample-other',name:'样本模型 B'}]}];
const presets=[{id:'dsh-stack',name:'dsh-stack模式'},{id:'standard',name:'standard'}];
const sessions=[{id:'sample-author',title:'样本 · 主开发',workspaceId:'sample-workspace-main',cwd:'D:\\\\sample\\\\main',status:'running',selectable:true},{id:'sample-unassigned-source',title:'样本 · 未登记来源',workspaceId:'__unassigned__',workspaceKind:'unassigned',cwd:'D:\\\\sample\\\\unassigned-session-cwd',status:'idle',selectable:true},{id:'sample-other-source',title:'样本 · 跨目录来源（长名称触达与换行验收）',workspaceId:'sample-workspace-alt',cwd:'D:\\\\sample\\\\alternate',status:'idle',selectable:true},{id:'sample-reviewer',title:'样本 · 审查会话',workspaceId:'sample-workspace-review',cwd:'D:\\\\sample\\\\review',status:'idle',selectable:true},{id:'sample-reviewer-b',title:'样本 · 忙碌审查会话',workspaceId:'sample-workspace-review',cwd:'D:\\\\sample\\\\busy-review',status:'running',selectable:true},{id:'sample-global-author',title:'样本 · 全局发起会话',workspaceId:'sample-workspace-main',cwd:'D:\\\\sample\\\\global-author-cwd',status:'idle',selectable:true},{id:'sample-global-reviewer',title:'样本 · 全局审查会话',workspaceId:'sample-workspace-review',cwd:'D:\\\\sample\\\\global-reviewer-cwd',status:'idle',selectable:true},{id:'sample-archived',title:'样本 · 已归档对话',workspaceId:'sample-workspace-review',cwd:'D:\\\\sample\\\\archive',status:'inactive',selectable:false,unavailableReason:'样本：已归档，无法恢复'}];
const workspaces=[{id:'sample-workspace-main',title:'样本 · 主工作区',path:'D:\\\\sample\\\\workspace-main'},{id:'sample-workspace-alt',title:'样本 · 其他工作区',path:'D:\\\\sample\\\\workspace-alt'},{id:'sample-workspace-review',title:'样本 · 审查工作区',path:'D:\\\\sample\\\\workspace-review'},{id:'__unassigned__',title:'未分配工作区',path:'',kind:'unassigned'},{id:'sample-workspace-empty',title:'样本 · 空工作区',path:'D:\\\\sample\\\\empty'}];
const catalog={workspaces,sessions,truncated:false};
const builtinRoleRows=[{id:'review',label:'审查',titlePrefix:'同砚·审查：',defaultAccessMode:'read',builtin:true},{id:'develop',label:'开发',titlePrefix:'同砚·开发：',defaultAccessMode:'write',builtin:true},{id:'research',label:'调研',titlePrefix:'同砚·调研：',defaultAccessMode:'read',builtin:true},{id:'verify',label:'验证',titlePrefix:'同砚·验证：',defaultAccessMode:'read',builtin:true},{id:'docs',label:'文档',titlePrefix:'同砚·文档：',defaultAccessMode:'write',builtin:true}];
const customRoleRows=[];
let reviewSequence=0;
const tasks=[{id:'sample-review-1',title:'样本 · 客户端协作审查',requesterId:'sample-author',targetSessionId:'sample-reviewer',status:'reviewing',phase:'awaiting-result',task:'样本任务：审查客户端的字段展示与验证证据。',acceptance:'样本标准：实际值可见；保留验证命令与退出码。',repoPath:'D:\\\\dsh-plugins\\\\dsh-session-collab',review:{workspace:'D:\\\\code_review',workspaceReason:'样本：未指定来源仓库，使用默认工作区',provider:'sample-local',model:'sample-review',preset:'dsh-stack',reasoningEffort:'xhigh',fallbackReason:'样本：主模型请求失败，已采用回退模型'},createdAt:'2026-12-14T07:40:00+08:00',updatedAt:'2026-12-14T07:55:00+08:00',events:[{type:'review',title:'样本 · 审查意见',text:'样本记录：右栏需要显示已选择的工作区与原因。',at:'2026-12-14T07:45:00+08:00',sessionId:'sample-reviewer'},{type:'modification',title:'样本 · 字段展示调整',text:'样本记录：补充审查参数与当前阶段。',at:'2026-12-14T07:50:00+08:00',sessionId:'sample-author',changedFiles:['client.js','client.css']},{type:'check',title:'样本 · 验证记录',text:'这里的命令与退出码均为样本输入，不是本次测试结果。',at:'2026-12-14T07:55:00+08:00',sessionId:'sample-author',changedFiles:['test/client.test.mjs'],checks:[{command:'node --test test/client.test.mjs',exitCode:0,output:'样本输出：13 项测试通过。'},{command:'node --check client.js',status:'样本：已运行'}]}]},{id:'sample-unknown-2',title:'样本 · 未知状态任务',requesterId:'sample-author',targetSessionId:'sample-reviewer-b',status:'future-state',createdAt:'2026-12-14T07:30:00+08:00',updatedAt:'2026-12-14T07:35:00+08:00',events:[{type:'blocked',title:'样本 · 等待资料',text:'样本输入：未提供审查配置，按未记录展示。',at:'2026-12-14T07:35:00+08:00'}]}];
for(let i=1;i<=13;i++)tasks.push({id:'sample-global-'+i,title:'样本 · 全局无关委托 '+i+' · 这是一个较长的标题，用于确认列表会截断而不是挤在一起',requesterId:'sample-global-author',targetSessionId:'sample-global-reviewer',status:'completed',task:'全局公开协作样本',createdAt:'2026-12-14T07:10:00+08:00',updatedAt:'2026-12-14T07:20:00+08:00',events:[]});
const chatState={threads:[{id:'thread-sample-1',a:'sample-author',b:'sample-reviewer',createdAt:'2026-12-14T07:40:00+08:00',updatedAt:'2026-12-14T07:50:00+08:00',lastSeq:2,readBy:{'sample-author':1}},{id:'thread-sample-2',a:'sample-author',b:'sample-global-reviewer',createdAt:'2026-12-14T07:20:00+08:00',updatedAt:'2026-12-14T07:30:00+08:00',lastSeq:1,readBy:{}}],messages:{'sample-m1':{id:'sample-m1',threadId:'thread-sample-1',seq:1,from:'sample-reviewer',to:'sample-author',text:'样本：对等对话消息一（非协作任务）',hop:0,delivery:{state:'sent'},createdAt:'2026-12-14T07:45:00+08:00'},'sample-m2':{id:'sample-m2',threadId:'thread-sample-1',seq:2,from:'sample-author',to:'sample-reviewer',text:'样本：对等对话回复二',hop:1,replyTo:'sample-m1',delivery:{state:'sent'},createdAt:'2026-12-14T07:50:00+08:00'},'sample-m3':{id:'sample-m3',threadId:'thread-sample-2',seq:1,from:'sample-global-reviewer',to:'sample-author',text:'样本：另一个线程的消息',hop:0,delivery:{state:'sent'},createdAt:'2026-12-14T07:30:00+08:00'}}};
function chatSummary(sessionId){const threads=Object.values(chatState.threads).filter(t=>t.a===sessionId||t.b===sessionId).map(t=>({id:t.id,a:t.a,b:t.b,peer:t.a===sessionId?t.b:t.a,lastSeq:t.lastSeq,updatedAt:t.updatedAt,lastReadSeq:t.readBy[sessionId]||0,unread:Math.max(0,t.lastSeq-(t.readBy[sessionId]||0))})).sort((x,y)=>y.updatedAt.localeCompare(x.updatedAt));return {threads,unreadTotal:threads.reduce((n,t)=>n+t.unread,0)}}
const persistedServer=(()=>{try{const value=JSON.parse(window.name||'{}');return value.fixtureTag==='session-collab-server'?value:{}}catch{return {}}})();
if(persistedServer.settings)Object.assign(settings,persistedServer.settings);
if(Array.isArray(persistedServer.tasks))tasks.splice(0,tasks.length,...persistedServer.tasks);
if(Array.isArray(persistedServer.sessions))for(const saved of persistedServer.sessions){const row=sessions.find(item=>item.id===saved.id);if(row)Object.assign(row,saved)}
reviewSequence=persistedServer.reviewSequence||0;
const calls=[], navigation=[];
const control={hold:false,pending:[],collabHold:false,collabPending:[],errors:{},loseNextReviewResponse:false,reviewLedger:persistedServer.reviewLedger||{},reviewFollowups:persistedServer.reviewFollowups||0,followupsAtLoss:persistedServer.followupsAtLoss||null,lostPayload:persistedServer.lostPayload||null,updatedFirstAfterPage:false,badCursor:false,pendingReadFailure:false,incremental:null};
function persistServer(){window.name=JSON.stringify({fixtureTag:'session-collab-server',settings,tasks,reviewSequence,reviewLedger:control.reviewLedger,reviewFollowups:control.reviewFollowups,followupsAtLoss:control.followupsAtLoss,lostPayload:control.lostPayload,sessions})}
const nativeStorageGet=Storage.prototype.getItem;
Storage.prototype.getItem=function(key){if(key==='session-collab-pending-review'&&control.pendingReadFailure)throw new Error('样本：sessionStorage首次读取失败');return nativeStorageGet.call(this,key)};
const clone=value=>JSON.parse(JSON.stringify(value));
async function call(channel,endpoint,payload){
 calls.push({channel,endpoint:endpoint.slice('session-collab/'.length),payload:clone(payload)});
 if(channel!=='/api'||!endpoint.startsWith('session-collab/'))throw Error('Unexpected RPC target');
 endpoint=endpoint.slice('session-collab/'.length);
 if(control.errors[endpoint])return {ok:false,error:{message:control.errors[endpoint]}};
 if(endpoint==='styles')return {ok:true,value:${JSON.stringify(css)}};
 if(endpoint==='session/catalog')return {ok:true,value:clone(catalog)};
  if(endpoint==='snapshot'){
  if(control.hold||(Number.isSafeInteger(control.holdOffset)&&control.holdOffset===payload?.offset))await new Promise(resolve=>control.pending.push(resolve));
     const offset=Number.isSafeInteger(payload?.offset)&&payload.offset>=0?payload.offset:0;if(offset===0)control.updatedFirstAfterPage=false;else if(!control.updatedFirstAfterPage){tasks[0].updatedAt='2026-12-14T16:55:00+08:00';control.updatedFirstAfterPage=true}
     const pageTasks=control.incremental?tasks:tasks.slice(offset,offset+2);
     const page=pageTasks.map(task=>{const ackedFailure=!!task.acknowledgedAt&&['failed','delivery-unknown'].includes(task.status);return {...task,relationshipKey:JSON.stringify([task.requesterId,task.targetSessionId||task.id]),isHistory:ackedFailure||((task.status==='completed'&&settings.moveCompletedToHistory)||(task.status==='cancelled'&&settings.moveCancelledToHistory))&&!['pending','sending','unknown','failed'].includes(task.notificationStatus),needsAttention:!ackedFailure&&(['failed','delivery-unknown','future-state','waiting'].includes(task.status)||['pending','sending','unknown','failed'].includes(task.notificationStatus))}});
     const participantIds=new Set(page.flatMap(task=>[task.requesterId,task.targetSessionId,...(task.participants||[]).map(row=>row.sessionId)].filter(Boolean)));
     const pageSessions=sessions.filter(row=>participantIds.has(row.id));
     const nextOffset=offset+page.length<tasks.length?offset+page.length:null;
     const common={settings,...(payload?.sessionId?{chats:chatSummary(payload.sessionId)}:{}),autonomyBudget:{used:1,limit:4,blocked:false},...(control.statsOverride?{stats:control.statsOverride}:{}),capabilities:{createReview:true,taskActions:true},effectiveModules:control.effectiveModules||{peerChat:true,archiveCleanup:true,roleManager:true}};
     if(control.badCursor&&offset===0)return {ok:true,value:clone({tasks:page,sessions:pageSessions,...common,nextOffset:offset,truncated:true})};
     if(control.incremental){
       const st=control.incremental;const generation={store:st.store,settings:st.settings};
       const meta={generation,baseSeq:st.baseSeq,latestSeq:st.latestSeq,mutationRevision:st.mutationRevision};
       const incremental=payload&&payload.afterSeq!==undefined&&payload.generation&&payload.baseSeq!==undefined&&payload.mutationRevision!==undefined;
       const eligible=incremental&&payload.generation.store===generation.store&&payload.generation.settings===generation.settings&&payload.baseSeq===st.baseSeq&&st.baseSeq<=payload.afterSeq&&payload.afterSeq<=st.latestSeq;
       if(eligible){
         const changed=page.filter(task=>(task.lastEventSeq||0)>payload.afterSeq||(task.lastMutationRevision||0)>payload.mutationRevision);
         const ids=new Set(changed.flatMap(task=>[task.requesterId,task.targetSessionId,...(task.participants||[]).map(row=>row.sessionId)].filter(Boolean)));
         return {ok:true,value:clone({tasks:changed,sessions:sessions.filter(row=>ids.has(row.id)),...common,...meta,resetCursor:false,afterSeq:st.latestSeq,nextOffset:null,truncated:false})};
       }
       return {ok:true,value:clone({tasks:page,sessions:pageSessions,...common,...meta,resetCursor:true,afterSeq:st.latestSeq,nextOffset,truncated:nextOffset!==null})};
     }
     return {ok:true,value:clone({tasks:page,sessions:pageSessions,...common,nextOffset,truncated:nextOffset!==null})};
 }
 if(endpoint==='relationship/action'){const task=tasks.find(row=>row.id===payload.taskId);if(!task)return {ok:false,error:{message:'样本：任务不存在'}};const pinned=payload.action==='pin';if(pinned&&task.requesterId!==payload.sourceSessionId)return {ok:false,error:{message:'样本：来源校验失败'}};const relationshipKey=JSON.stringify([task.requesterId,task.targetSessionId||task.id]);settings.pinnedCollaborations=settings.pinnedCollaborations.filter(key=>key!==relationshipKey);if(pinned)settings.pinnedCollaborations.push(relationshipKey);persistServer();return {ok:true,value:clone({taskId:task.id,relationshipKey,pinned,pinnedCollaborations:settings.pinnedCollaborations})}};
 if(endpoint==='settings/get')return {ok:true,value:clone({settings,providers,presets,version:'1.0.8'})};
 if(endpoint==='settings/update'){Object.assign(settings,payload.patch);persistServer();return {ok:true,value:clone({settings,providers,presets,version:'1.0.8'})}};
 if(endpoint==='review/create'){
   const prior=control.reviewLedger[payload.requestId];if(prior){if(JSON.stringify(prior.payload)!==JSON.stringify(payload))return {ok:false,error:{message:'样本：同一requestId载荷不一致'}};return {ok:true,value:clone(prior.receipt)}};
    const created={id:'sample-created-'+(++reviewSequence),title:'样本 · 跨工作区新建委托 '+reviewSequence,requesterId:payload.sourceSessionId,targetSessionId:payload.targetSessionId,status:'queued',task:payload.task,acceptance:payload.acceptance,repoPath:payload.repoPath,createdAt:'2026-12-14T14:10:00+08:00',updatedAt:'2026-12-14T14:10:00+08:00'};
   const receipt={taskId:created.id,status:created.status};control.reviewLedger[payload.requestId]={payload:clone(payload),receipt};control.reviewFollowups++;tasks.push(created);persistServer();if(control.loseNextReviewResponse){control.loseNextReviewResponse=false;control.lostPayload=clone(payload);persistServer();return {ok:false,error:{message:'样本：服务端已保存并followup，响应丢失'}}}
   return {ok:true,value:clone(receipt)};
  }
 if(endpoint==='collab/roles/list')return {ok:true,value:{roles:clone([...builtinRoleRows,...customRoleRows])}};
 if(endpoint==='collab/roles/save'){
   const role=clone(payload.role);const index=customRoleRows.findIndex(row=>row.id===role.id);
   if(index>=0)customRoleRows[index]=role;else customRoleRows.push(role);
   return {ok:true,value:{role,roles:clone([...builtinRoleRows,...customRoleRows])}};
 }
 if(endpoint==='collab/roles/delete'){
   const index=customRoleRows.findIndex(row=>row.id===payload.id);
   if(index<0)return {ok:false,error:{code:'invalid-input',message:'样本：未知自定义角色'}};
   const [role]=customRoleRows.splice(index,1);
   return {ok:true,value:{id:role.id,role,roles:clone([...builtinRoleRows,...customRoleRows])}};
 }
 if(endpoint==='collab/spawn'){
   if(control.collabHold)await new Promise(resolve=>control.collabPending.push(resolve));
   const created={id:'sample-collab-'+(++reviewSequence),title:'同砚·开发：'+String(payload.task||'').slice(0,24),requesterId:payload.sourceSessionId,targetSessionId:'sample-collab-target-'+reviewSequence,status:'queued',task:payload.task,acceptance:payload.acceptance,repoPath:payload.repoPath||'',accessMode:payload.accessMode||'read',writeScopes:payload.writeScopes||[],origin:'spawn',collabRoleId:payload.collabRoleId,roleLabel:'开发',agentPresetId:'dsh-stack',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
   tasks.push(created);persistServer();
   return {ok:true,value:{taskId:created.id,status:created.status,targetSessionId:created.targetSessionId,collabRoleId:created.collabRoleId,roleLabel:created.roleLabel,accessMode:created.accessMode,writeScopes:created.writeScopes,agentPresetId:created.agentPresetId}};
 }
 if(endpoint==='task/action'){
   if(payload.action==='acknowledge'){
     const target=tasks.find(row=>row.id===payload.taskId);
     if(!target)return {ok:false,error:{code:'not-found',message:'样本：任务不存在'}};
     if(target.requesterId!==payload.sourceSessionId)return {ok:false,error:{code:'forbidden',message:'样本：仅任务发起会话可操作'}};
     if(!['failed','delivery-unknown'].includes(target.status))return {ok:false,error:{code:'conflict',message:'样本：仅失败或交接待核实的任务可以标记已处理'}};
     if(!target.acknowledgedAt){
       if(payload.expectedUpdatedAt!==undefined&&payload.expectedUpdatedAt!==target.updatedAt)return {ok:false,error:{code:'conflict',message:'样本：任务在读取后已变化，请刷新后重试'}};
       target.acknowledgedAt=new Date().toISOString();target.acknowledgedBy=payload.sourceSessionId;target.updatedAt=target.acknowledgedAt;persistServer();
     }
     return {ok:true,value:clone({taskId:target.id,status:target.status,requesterId:target.requesterId,acknowledgedAt:target.acknowledgedAt,acknowledgedBy:target.acknowledgedBy,alreadyAcknowledged:false})};
   }
   return {ok:true,value:{taskId:payload.taskId,status:'cancelled'}};
 }
  if(endpoint==='task/cleanup-stale'){
    if(payload?.dryRun===true)return {ok:true,value:{dryRun:true,candidateCount:2,candidates:[{id:'sample-stale-a',status:'failed',ageMs:90000000},{id:'sample-stale-b',status:'delivery-unknown',ageMs:100000000}],skipped:{'notification:pending':1}}};
    return {ok:true,value:{removed:2,ids:payload?.candidateIds||['sample-stale-a','sample-stale-b'],retained:0}};
  }
 if(endpoint==='task/archive-cleanup'){
   if(payload?.action==='trash-list')return {ok:true,value:clone(control.archiveTrash||{version:1,batches:[],total:0,expiredCount:0,now:'2026-12-30T12:00:00.000Z'})};
   if(payload?.action==='purge-expired'){
     if(payload.dryRun===true)return {ok:true,value:{dryRun:true,expiredCount:control.archiveTrash?.expiredCount||0,expiredTaskIds:[],total:control.archiveTrash?.total||0}};
     return {ok:true,value:{purged:payload.expectedCount||0,purgedTaskIds:Array.from({length:payload.expectedCount||0},(_,i)=>'expired-'+i),retained:(control.archiveTrash?.total||0)-(payload.expectedCount||0)}};
   }
   if(payload?.dryRun===true)return {ok:true,value:clone({dryRun:true,scope:payload.scope,previewToken:'preview-token-1',candidateCount:2,candidateIds:['sample-archive-a','sample-archive-b'],previewIds:['archive-','archive-'],statusDistribution:{completed:1,failed:1},dateDistribution:{'2026-10-01':2},retainedActiveCount:1,protectedCount:2,skipped:{pinned:1,'role-session':1},expectedCount:2})};
   const batch={batchId:'cleanup-sample-1',removed:payload.expectedCount,retained:5,backupPath:'D:\\sample\\backups\\cleanup-sample-1.ndjson',retainedUntil:'2027-01-06T12:00:00.000Z'};
   control.archiveTrash={version:1,batches:[{batchId:batch.batchId,deletedAt:'2026-12-30T12:00:00.000Z',retainedUntil:batch.retainedUntil,expired:false,scope:payload.scope,backupPath:batch.backupPath,items:[{taskId:'sample-archive-a',status:'completed',requesterId:'sample-author',targetSessionId:'sample-reviewer',updatedAt:'2026-10-01T00:00:00.000Z'}]}],total:1,expiredCount:0,now:'2026-12-30T12:00:00.000Z'};
   return {ok:true,value:clone(batch)};
 }
 if(endpoint==='task/archive-restore'){
   const batch=control.archiveTrash?.batches?.[0];
   if(payload?.batchId){control.archiveTrash={version:1,batches:[],total:0,expiredCount:0,now:'2026-12-30T12:00:00.000Z'};return {ok:true,value:clone({restored:2,restoredTaskIds:['sample-archive-a','sample-archive-b'],skipped:[],conflicts:[]})};}
   if(batch&&batch.items.some(item=>item.taskId===payload?.taskId)){batch.items=batch.items.filter(item=>item.taskId!==payload.taskId);control.archiveTrash.total=batch.items.length;return {ok:true,value:clone({restored:1,restoredTaskIds:[payload.taskId],skipped:[],conflicts:[]})};}
   return {ok:true,value:clone({restored:0,restoredTaskIds:[],skipped:[{taskId:payload?.taskId||null,batchId:payload?.batchId||null,reason:'not-found'}],conflicts:[]})};
 }
 if(endpoint==='peer_chat_read'){
   const t=chatState.threads.find(row=>row.id===payload.threadId);if(!t)return {ok:false,error:{code:'CHAT_THREAD_NOT_FOUND',message:'样本：线程不存在'}};
   const after=payload.after??0,limit=payload.limit??50;
   const msgs=Object.values(chatState.messages).filter(m=>m.threadId===t.id&&m.seq>after).sort((a,b)=>a.seq-b.seq).slice(0,limit);
   const readThrough=msgs.length?msgs[msgs.length-1].seq:t.lastSeq;
   t.readBy[payload.sessionId]=Math.max(t.readBy[payload.sessionId]||0,readThrough);
   return {ok:true,value:clone({ok:true,thread:{id:t.id,a:t.a,b:t.b,lastSeq:t.lastSeq,updatedAt:t.updatedAt,peer:t.a===payload.sessionId?t.b:t.a},messages:msgs,readThrough,unread:Math.max(0,t.lastSeq-(t.readBy[payload.sessionId]||0)),hasMore:t.lastSeq>(msgs.length?msgs[msgs.length-1].seq:after)})};
 }
 if(endpoint==='peer_chat_send'){
   const peer=payload.to;
   const t=chatState.threads.find(row=>row.id===payload.threadId)||chatState.threads.find(row=>(row.a===payload.sessionId&&row.b===peer)||(row.b===payload.sessionId&&row.a===peer));
   if(!t)return {ok:false,error:{code:'CHAT_THREAD_NOT_FOUND',message:'样本：线程不存在'}};
   const seq=t.lastSeq+1,id='sample-m'+seq+'-'+Date.now();
   chatState.messages[id]={id,threadId:t.id,seq,from:payload.sessionId,to:peer,text:payload.text,hop:0,delivery:{state:'sent'},createdAt:new Date().toISOString()};
   t.lastSeq=seq;t.updatedAt=new Date().toISOString();
   return {ok:true,value:clone({ok:true,duplicate:false,message:chatState.messages[id],thread:{id:t.id,a:t.a,b:t.b,lastSeq:t.lastSeq,updatedAt:t.updatedAt,peer}})};
 }
 if(endpoint==='peer_chat_thread_delete'){
   if(payload.confirm!==true)return {ok:false,error:{code:'CHAT_CONFIRM_REQUIRED',message:'样本：需要确认'}};
   const index=chatState.threads.findIndex(row=>row.id===payload.threadId);
   if(index<0)return {ok:false,error:{code:'CHAT_THREAD_NOT_FOUND',message:'样本：线程不存在'}};
   if(Object.values(chatState.messages).some(m=>m.threadId===payload.threadId&&m.delivery.state==='sending'))return {ok:false,error:{code:'CHAT_THREAD_BUSY',message:'样本：线程有发送中的消息'}};
   chatState.threads.splice(index,1);
   for(const [id,m] of Object.entries(chatState.messages))if(m.threadId===payload.threadId)delete chatState.messages[id];
   return {ok:true,value:{ok:true,deleted:true,threadId:payload.threadId}};
 }
 throw Error('Unexpected endpoint '+endpoint);
}
const slots=new Map();
window.__ModuleLoader__={load(definition){window.__UI_PLUGIN__=definition.factory(name=>{if(name!=='react')throw Error(name);return React})}};
${client}
window.__UI_PLUGIN__.apply({get(name){return name==='connection'?{rpc:{call}}:name==='uiWorkspace'?{openSession:id=>navigation.push(id)}:undefined},slots:{inject(name,callback){callback()},register(meta,component){slots.set(meta.name,component)}}});
const root=ReactDOM.createRoot(document.getElementById('root'));
let revision=0;
function mount(view='conversation.view',currentSessionId='sample-author'){root.render(h(slots.get(view),{key:++revision,sessionId:currentSessionId}))}
window.fixture={calls,navigation,settings,control,chatState,mount,persistServer,replaceTasks(rows){tasks.splice(0,tasks.length,...clone(rows));persistServer()},updateTask(id,patch){const row=tasks.find(row=>row.id===id);Object.assign(row,patch);if(control.incremental){control.incremental.mutationRevision+=1;row.lastMutationRevision=control.incremental.mutationRevision;control.incremental.latestSeq+=1;row.lastEventSeq=control.incremental.latestSeq}persistServer()},removeTask(id){const index=tasks.findIndex(row=>row.id===id);if(index>=0)tasks.splice(index,1);if(control.incremental){control.incremental.store+=1;control.incremental.baseSeq=control.incremental.latestSeq}persistServer()},setSession(id,patch){Object.assign(sessions.find(row=>row.id===id),patch);persistServer()},setSessionState(id,status){Object.assign(sessions.find(row=>row.id===id),{status});persistServer()},seedReview(payload,receipt){control.reviewLedger[payload.requestId]={payload:clone(payload),receipt:clone(receipt)};control.reviewFollowups++;tasks.push({id:receipt.taskId,title:'样本 · 预存待核查任务',requesterId:payload.sourceSessionId,targetSessionId:payload.targetSessionId,status:receipt.status,task:payload.task,acceptance:payload.acceptance,createdAt:'2026-12-14T13:00:00+08:00',updatedAt:'2026-12-14T13:00:00+08:00'});persistServer()},get tasks(){return clone(tasks)},release(){control.hold=false;control.pending.splice(0).forEach(resolve=>resolve())},get registration(){return [...slots.keys()]},get version(){return React.version}};
document.querySelector('[data-view=conversation]').onclick=()=>mount();
document.querySelector('[data-view=settings]').onclick=()=>mount('settings.section');
mount();
if(document.documentElement.dataset.autoselect==='true')setTimeout(()=>document.querySelector('.ty-task')?.click(),600);
`
const html = auto => `<!doctype html><html lang="zh-CN" data-autoselect="${auto}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>同砚 · 离线样本验收</title><style>html,body{margin:0;min-width:0;background:#14232b;--dsw-alias-bg-base:transparent;--dsw-alias-bg-layer-1:#16244444;--dsw-alias-label-primary:#000}body{font-family:'Segoe UI','Microsoft YaHei',sans-serif}#sample-banner{padding:12px 16px;background:#fff4d6;color:#59401a;border-bottom:1px solid #c9b887;font-size:14px;line-height:1.6;overflow-wrap:anywhere}#sample-banner strong{font-weight:700}#sample-controls{display:flex;gap:8px;padding:8px 16px;border-bottom:1px solid #cbd4cc}#sample-controls button{min-height:44px;padding:8px 12px;background:#f8f8f5;border:1px solid #52645e;border-radius:8px;color:#243331}</style></head><body><div id="sample-banner"><strong>样本验收 · 模拟 RPC · 非真实宿主</strong><br>运行真实客户端组件与宿主 React DOM；任务、模型、过程及命令输出为标注样本。</div><nav id="sample-controls" aria-label="样本夹具切换"><button data-view="conversation">协作组件样本</button><button data-view="settings">设置组件样本</button></nav><div id="root"></div><script>${script(runtime)}</script><script>${script(bootstrap)}</script></body></html>`
await fs.writeFile(path.join(artifacts, 'fixture.html'), html(false))
await fs.writeFile(path.join(artifacts, 'screenshot.html'), html(true))

const profile = path.join(artifacts, `edge-profile-${process.pid}`)
const browser = spawn(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions', '--allow-file-access-from-files', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
let ws
const errors = []
const measurements = []
try {
 let port
 for(let n=0;n<150;n++){try{port=Number((await fs.readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);break}catch{await pause(50)}}
 assert.ok(port, 'Edge opened its local DevTools channel')
 const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
 const target = targets.find(row=>row.type==='page')
 assert.ok(target)
 ws = new WebSocket(target.webSocketDebuggerUrl)
 await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject})
 let seq=0
 const pending=new Map()
 ws.onmessage=event=>{const msg=JSON.parse(event.data);if(msg.id){const request=pending.get(msg.id);pending.delete(msg.id);if(msg.error)request.reject(Error(msg.error.message));else request.resolve(msg.result)}else if(msg.method==='Runtime.exceptionThrown')errors.push(msg.params.exceptionDetails.exception?.description||msg.params.exceptionDetails.text)}
 const cdp=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}))})
 const evaluate=async expression=>{const result=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);return result.result.value}
 const wait=async expression=>{for(let n=0;n<150;n++){if(await evaluate(expression))return;await pause(25)}throw Error('Timed out: '+expression+'; '+JSON.stringify(await evaluate('document.body.innerText.slice(0,1500)')))}
 const check=async(label,expression)=>{const actual=await evaluate(expression);if(actual!==true)console.error(JSON.stringify(await evaluate(`({label:${JSON.stringify(label)},innerWidth,clientWidth:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth,wide:[...document.querySelectorAll('body *')].filter(n=>n.getBoundingClientRect().right>innerWidth).slice(0,8).map(n=>({tag:n.tagName,cls:n.className,right:n.getBoundingClientRect().right}))})`)));assert.equal(actual,true,label);measurements.push({check:label,passed:true})}
 const click=async text=>{await evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)});if(!b)throw Error('Button absent');b.click()})()`)}
 const capture=async name=>{const {cssContentSize}=await cdp('Page.getLayoutMetrics');const width=await evaluate('innerWidth');const image=await cdp('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width,height:cssContentSize.height,scale:1}});const bytes=Buffer.from(image.data,'base64');assert.equal(bytes.readUInt32BE(16),width,'screenshot has the requested viewport width');await fs.writeFile(path.join(artifacts,name),bytes)}
 await cdp('Runtime.enable')
 await cdp('Page.enable')
 await cdp('Network.enable')
 await cdp('Network.setBlockedURLs',{urls:['http://*','https://*']})
 await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
 await cdp('Page.navigate',{url:pathToFileURL(path.join(artifacts,'fixture.html')).href})
 await wait('!!window.fixture && !!document.querySelector(".ty-task")')
 await check('host React runtime and actual slots are mounted',`['18.3.1','19.3.1'].includes(fixture.version)&&fixture.registration.includes('conversation.view')&&fixture.registration.includes('settings.section')&&fixture.registration.includes('settings.section.icon')`)
 await check('sample banner prominently labels synthetic RPC and data',`document.querySelector('#sample-banner').innerText.includes('非真实宿主')`)
 await check('plugin background stays opaque under transparent host theme variables',`[['.ty-root','rgb(20, 35, 43)'],['.ty-top','rgb(17, 32, 39)'],['.ty-rail','rgb(16, 32, 39)'],['.ty-inspector','rgb(23, 42, 50)']].every(([selector,color])=>getComputedStyle(document.querySelector(selector)).backgroundColor===color)`)
 await check('header offers the current theme and one switch button',`document.querySelector('[aria-label="切换同砚主题"]')?.innerText.includes('墨蓝书房')===true`)
 for(const [name,color] of [['宣纸青墨','rgb(243, 239, 228)'],['烟青磨砂','rgb(220, 230, 227)']]){
  await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
  await wait(`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('${name}')`)
  await check(name+' uses its own opaque background',`getComputedStyle(document.querySelector('.ty-root')).backgroundColor==='${color}'`)
 }
 await evaluate('fixture.mount()')
 await wait(`!!document.querySelector('.ty-task')`)
 await check('reopening the pane restores the selected theme',`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('烟青磨砂')&&getComputedStyle(document.querySelector('.ty-root')).backgroundColor==='rgb(220, 230, 227)'`)
 await evaluate('location.reload()')
 await wait(`!!window.fixture&&!!document.querySelector('.ty-task')`)
 await check('page reload restores the selected theme',`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('烟青磨砂')&&getComputedStyle(document.querySelector('.ty-root')).backgroundColor==='rgb(220, 230, 227)'`)
 await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
 await wait(`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('墨蓝书房')`)
 await check('the third switch cycles back to the default theme',`getComputedStyle(document.querySelector('.ty-root')).backgroundColor==='rgb(20, 35, 43)'`)
 await evaluate('fixture.control.hold=true;fixture.mount()')
 await wait(`document.body.innerText.includes('正在读取协作关系')`)
 await check('loading disables create review',`[...document.querySelectorAll('.ty-top button')].find(b=>b.textContent.includes('发起审查')).disabled`)
 await capture('desktop-loading-1440.png')
 await evaluate('fixture.release()')
 await wait(`document.querySelectorAll('.ty-task').length===15`)
   await check('global paging keeps 15 roots, same source hint, participant metadata and append IDs despite updatedAt change',`(()=>{const pages=fixture.calls.filter(c=>c.endpoint==='snapshot').slice(-8);return document.querySelectorAll('.ty-task').length===15&&pages.length===8&&pages.every(c=>c.payload.sessionId==='sample-author')&&pages.map(c=>c.payload.offset||0).join(',')==='0,2,4,6,8,10,12,14'&&document.querySelectorAll('.ty-task-relation')[2].innerText.includes('全局发起会话')&&fixture.tasks[0].updatedAt==='2026-12-14T16:55:00+08:00'})()`)
  await check('desktop task cards keep nonshrinking height and separate title relation and meta lines',`(()=>{const rows=[...document.querySelectorAll('.ty-task')];return rows.length===15&&rows.every((item,i)=>{const title=item.querySelector('.ty-task-title'),rel=item.querySelector('.ty-task-relation'),meta=item.querySelector('.ty-task-meta'),status=meta.querySelector('.ty-status'),time=meta.querySelector('time'),box=item.getBoundingClientRect(),a=title.getBoundingClientRect(),b=rel.getBoundingClientRect(),c=meta.getBoundingClientRect(),s=status.getBoundingClientRect(),t=time.getBoundingClientRect();return getComputedStyle(item).flexShrink==='0'&&getComputedStyle(title).webkitLineClamp==='2'&&getComputedStyle(rel).textOverflow==='ellipsis'&&box.height>=90&&b.top>=a.bottom+6&&c.top>=b.bottom+6&&s.right+4<=t.left&&(!i||box.top>=rows[i-1].getBoundingClientRect().bottom+7)})})()`)
  await capture('desktop-global-taskrail-1440.png')
  await evaluate(`fixture.mount('conversation.view','sample-unassigned-source')`)
  await wait(`document.querySelectorAll('.ty-task').length===15`)
  await evaluate(`fixture.scopeSnapshotCount=fixture.calls.filter(c=>c.endpoint==='snapshot').length`)
  await click('当前会话')
  await wait(`!!document.querySelector('.ty-layout[data-empty-filter="true"]')`)
  await check('empty current scope keeps rail and return-all controls visible',`!!document.querySelector('.ty-layout[data-empty-filter="true"] .ty-rail')&&document.querySelector('.ty-main').innerText.includes('返回所有会话')`)
  await capture('desktop-current-empty-1440.png')
  await click('所有会话')
  await wait(`document.querySelectorAll('.ty-task').length===15`)
  await check('all-scope restores roots without snapshot reload',`fixture.calls.filter(c=>c.endpoint==='snapshot').length===fixture.scopeSnapshotCount`)
  await evaluate('fixture.mount()')
  await wait(`document.querySelectorAll('.ty-task').length===15`)
  await evaluate(`document.querySelectorAll('.ty-task')[1].click()`)
 await wait(`document.querySelector('.ty-detail-title').innerText.includes('未知状态')`)
 await check('task click changes detail and marks the selected task',`document.querySelectorAll('.ty-task')[1].getAttribute('aria-current')==='true'`)
 await check('unknown status and missing preset are visible without inferred completion',`document.querySelector('.ty-inspector').innerText.includes('尚未记录')&&!document.querySelector('.ty-inspector').innerText.includes('dsh-stack')&&document.querySelector('.ty-inspector').innerText.includes('任务状态未知')`)
 await capture('desktop-unknown-1440.png')
 await evaluate(`document.querySelectorAll('.ty-task')[0].click()`)
 await check('inspector displays all actual review fields',`['D:\\\\code_review','样本：未指定来源仓库，使用默认工作区','sample-local','sample-review','dsh-stack','awaiting-result','xhigh','样本：主模型请求失败，已采用回退模型'].every(value=>document.querySelector('.ty-inspector').innerText.includes(value))`)
 await check('event evidence displays files, command, exit zero, and literal sample output',`['client.js','client.css','test/client.test.mjs','node --test test/client.test.mjs','退出码：0','样本输出：13 项测试通过。'].every(value=>document.querySelector('.ty-timeline').innerText.includes(value))`)
 await check('desktop has no horizontal overflow',`document.documentElement.scrollWidth<=document.documentElement.clientWidth`)
 await evaluate(`document.querySelector('.ty-person button').click()`)
 await check('participant navigation uses the selected session',`fixture.navigation[0]==='sample-author'`)
 await capture('desktop-detail-1440.png')
 await click('发起审查')
 await wait(`!!document.querySelector('[role=dialog]')`)
 await check('dialog initially focuses a real form control',`document.activeElement===document.querySelector('[role=dialog] textarea')`)
 await evaluate(`document.querySelector('[role=dialog]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
 await wait(`!document.querySelector('[role=dialog]')`)
 await check('dialog escape restores create button focus',`document.activeElement.textContent.includes('发起审查')`)
  await click('发起审查')
  await wait(`!!document.querySelector('#ty-source-workspace')&&!!document.querySelector('#ty-target-mode')`)
  await wait(`fixture.calls.some(c=>c.endpoint==='session/catalog')`)
  await check('catalog defaults to the current source and lists all workspaces',`document.querySelector('#ty-source-session').value==='sample-author'&&document.querySelector('#ty-source-workspace').options.length===6&&document.querySelector('#ty-source-workspace').options[1].text.includes('D:\\\\sample\\\\workspace-main')`)
  await evaluate(`fixture.control.errors['session/catalog']='样本：目录读取失败';document.querySelector('.ty-catalog-heading button').click()`)
  await wait(`document.querySelector('[role=alert]')?.innerText.includes('目录读取失败')`)
  await check('catalog load errors expose a retry action',`document.querySelector('[role=alert]').innerText.includes('重试加载目录')`)
  await evaluate(`delete fixture.control.errors['session/catalog'];[...document.querySelectorAll('button')].find(b=>b.textContent.includes('重试加载目录')).click()`)
  await wait(`!document.querySelector('[role=alert]')&&document.querySelector('#ty-source-session')?.value==='sample-author'`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-source-workspace');s.value='sample-workspace-empty';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await check('empty source workspace is named and has no conversations',`document.querySelector('#ty-source-session').disabled&&document.querySelector('.ty-review-selectors').innerText.includes('此工作区没有对话')`)
   await evaluate(`(()=>{const s=document.querySelector('#ty-source-workspace');s.value='__unassigned__';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await wait(`document.querySelector('#ty-source-session').value==='sample-unassigned-source'`)
   await check('unassigned workspace is explicit and source cwd remains the code-directory default',`document.querySelector('[data-review-source-workspace]').innerText.includes('未分配工作区（未登记）')&&document.querySelector('[data-review-source-code-directory]').innerText.includes('unassigned-session-cwd')&&document.querySelector('[data-review-target-workspace]').innerText.includes('未分配工作区（未登记）')`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-source-workspace');s.value='sample-workspace-alt';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await wait(`document.querySelector('#ty-source-session').value==='sample-other-source'`)
  await check('source can be selected from another workspace without session IDs',`document.querySelector('#ty-source-workspace').value==='sample-workspace-alt'&&document.querySelector('.ty-review-summary').innerText.includes('样本 · 跨目录来源')&&document.querySelector('.ty-review-summary').innerText.includes('D:\\\\sample\\\\alternate')`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-target-mode');s.value='existing';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await check('the source cannot be reused as its own target',`[...document.querySelector('#ty-target-session').options].some(o=>o.value==='sample-other-source'&&o.disabled&&o.text.includes('不能选择被审对话本身'))`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-target-workspace');s.value='sample-workspace-empty';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await check('empty target workspace explains that no sessions are available',`document.querySelector('#ty-target-session').disabled&&document.querySelector('.ty-review-selectors').innerText.includes('此工作区没有对话')`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-target-workspace');s.value='sample-workspace-review';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await check('busy and unrecoverable target choices explain why they are disabled',`[...document.querySelector('#ty-target-session').options].some(o=>o.value==='sample-reviewer-b'&&o.disabled&&o.text.includes('忙碌'))&&[...document.querySelector('#ty-target-session').options].some(o=>o.value==='sample-archived'&&o.disabled&&o.text.includes('已归档'))`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-target-session');s.value='sample-reviewer';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await evaluate(`(()=>{const set=(el,value)=>{Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))};set(document.querySelectorAll('[role=dialog] textarea')[0],'样本跨工作区审查');set(document.querySelectorAll('[role=dialog] textarea')[1],'任务进入所选source会话列表');})()`)
  await click('核对审查委托')
  await check('confirmation names both selected sides and the existing mode',`document.querySelector('[data-review-source]').innerText.includes('样本 · 跨目录来源')&&document.querySelector('[data-review-target]').innerText.includes('样本 · 审查会话')&&document.querySelector('[aria-label="审查双方与交接方式"]').innerText.includes('选择已有审查对话')`)
     await check('source code cwd and existing reviewer workspace and cwd are distinct',`document.querySelector('[data-review-source-code-directory]').innerText.includes('alternate')&&document.querySelector('[data-review-source-workspace]').innerText.includes('workspace-alt')&&document.querySelector('[data-review-target-workspace]').innerText.includes('workspace-review')&&document.querySelector('[data-review-target-cwd]').innerText.includes('sample')`)
   await click('确认委派已有对话')
  await wait(`document.querySelector('.ty-task')?.innerText.includes('跨工作区新建委托')`)
  await check('existing target RPC sends exact selected source and target',`fixture.calls.some(c=>c.endpoint==='review/create'&&c.payload.sourceSessionId==='sample-other-source'&&c.payload.targetSessionId==='sample-reviewer'&&!Object.hasOwn(c.payload,'repoPath'))`)
  await check('cross-source created task is selected',`document.querySelector('.ty-task[aria-current="true"]')?.innerText.includes('跨工作区新建委托')`)
  await check('cross-source task details show submitted review text',`document.querySelector('.ty-main').innerText.includes('样本跨工作区审查')`)
  await check('snapshot RPC follows the selected source',`fixture.calls.some(c=>c.endpoint==='snapshot'&&c.payload.sessionId==='sample-other-source')`)
  await click('发起审查')
  await wait(`document.querySelector('#ty-source-session')?.value==='sample-other-source'`)
  await evaluate(`(()=>{const set=(el,value)=>{Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))};set(document.querySelectorAll('[role=dialog] textarea')[0],'样本自动新建审查');set(document.querySelectorAll('[role=dialog] textarea')[1],'自动新建target字段省略');})()`)
  await click('核对审查委托')
  await check('automatic mode shows code cwd apart from review workspace',`document.querySelector('[data-review-source-code-directory]').innerText.includes('D:\\\\sample\\\\alternate')&&document.querySelector('[data-review-target-workspace]').innerText.includes('D:\\\\sample\\\\workspace-alt')&&document.querySelector('[data-review-target]').innerText.includes('dsh-stack')`)
  await click('确认创建审查委托')
  await wait(`document.querySelector('.ty-task[aria-current="true"]')?.innerText.includes('跨工作区新建委托 2')`)
  await check('automatic new target omits targetSessionId and blank repoPath',`fixture.calls.some(c=>c.endpoint==='review/create'&&c.payload.sourceSessionId==='sample-other-source'&&!Object.hasOwn(c.payload,'targetSessionId')&&!Object.hasOwn(c.payload,'repoPath'))`)
  await check('automatic cross-source task is visible and selected',`document.querySelector('.ty-task[aria-current="true"]')?.innerText.includes('跨工作区新建委托 2')&&document.querySelector('.ty-main').innerText.includes('样本自动新建审查')`)
  await click('设置组件样本')
 await wait(`document.querySelectorAll('select').length>=8`)
 await check('settings exposes the new session runtime defaults and keeps legacy permission fields read-only', `document.querySelector('select[name="sessionDefaultPermissionPreset"]')?.value==='danger-full-access'&&document.querySelector('[name="sessionDefaultSubagents"]')?.checked===true&&document.querySelector('select[name="spawnPermissionPreset"]')?.value==='danger-full-access'&&document.querySelector('select[name="spawnPermissionPreset"]')?.disabled===true&&document.querySelector('[name="reviewFullAccess"]')?.disabled===true&&document.querySelector('[name="reviewSubagents"]')?.disabled===true&&document.querySelector('[data-legacy-permissions]')?.innerText.includes('只读')`)
 await check('settings renders four accessible groups and matching summary jump cards', `(()=>{const ids=['session-runtime','collaboration-policy','review-model','history-runtime'];const groups=[...document.querySelectorAll('.ty-settings-group')];if(groups.length!==4||groups.map(g=>g.dataset.group).join(',')!==ids.join(','))return false;if(!groups.every(g=>g.id==='ty-group-'+g.dataset.group&&!!g.querySelector('[data-group-toggle="'+g.dataset.group+'"]')))return false;if(!groups.every(g=>{const t=g.querySelector('[data-group-toggle="'+g.dataset.group+'"]');return t.type==='button'&&t.getAttribute('aria-controls')===g.id&&['true','false'].includes(t.getAttribute('aria-expanded'))}))return false;if([...document.querySelectorAll('[data-jump]')].map(j=>j.dataset.jump).join(',')!==ids.join(','))return false;return groups[0].dataset.expanded==='true'&&groups[1].dataset.expanded==='true'&&groups[2].dataset.expanded==='false'&&groups[3].dataset.expanded==='false'})()`)
 await check('collapsed review-model group keeps required controls mounted and focusable', `(()=>{const g=document.querySelector('[data-group="review-model"]');const input=g.querySelector('[name="defaultWorkspace"]');if(g.dataset.expanded!=='false'||!input||!input.required)return false;input.focus();return document.activeElement===input})()`)
 await evaluate(`document.querySelector('[data-jump="history-runtime"]').click()`)
 await wait(`document.querySelector('[data-group="history-runtime"]').dataset.expanded==='true'&&document.activeElement===document.querySelector('[data-group-toggle="history-runtime"]')`)
 await check('summary card jump expands the target group and focuses its heading button', `document.querySelector('[data-group-toggle="history-runtime"]').getAttribute('aria-expanded')==='true'&&document.activeElement===document.querySelector('[data-group-toggle="history-runtime"]')&&document.querySelector('[data-jump="history-runtime"]').innerText.includes('刷新间隔：5 秒')&&document.querySelector('[data-jump="history-runtime"]').innerText.includes('历史保留：永久展示')`)
 await check('settings exposes four collab proactivity levels with manual option', `document.querySelector('select[name="collabProactivity"]')?.value==='normal'&&[...document.querySelector('select[name="collabProactivity"]').options].map(o=>o.value).join(',')==='manual,low,normal,high'&&document.querySelector('[name="maxAutoCollabPerTask"]')?.value==='0'`)
  await wait(`document.querySelector('[data-current-workspace-policy]')?.innerText.includes('本工作区覆盖')`)
  await check('settings identifies the current workspace override and effective values', `document.querySelector('[data-current-workspace-policy]').innerText.includes('样本 · 主工作区')&&document.querySelector('[data-current-workspace-policy]').innerText.includes('静默')&&document.querySelector('[data-current-workspace-policy]').innerText.includes('热情度：high')&&document.querySelector('[data-workspace-policy="sample-workspace-main"]')?.innerText.includes('样本 · 主工作区')&&document.querySelector('[data-workspace-policy="sample-workspace-main"]')?.innerText.includes('上限 2')`)
  await check('current workspace policy renders as a light status bar with policy chips', `(()=>{const bar=document.querySelector('.ty-current-workspace-policy');return !!bar&&bar.querySelector('.ty-current-policy-head strong')?.textContent==='本工作区覆盖'&&bar.querySelector('.ty-current-policy-workspace')?.textContent==='样本 · 主工作区 · D:\\\\sample\\\\workspace-main'&&[...bar.querySelectorAll('.ty-policy-chip')].map(el=>el.textContent).join('|')==='静默|热情度：high|自动协作上限：2'})()`)
  await check('workspace policy rows render as compact cards with title path and policy chips', `(()=>{const card=document.querySelector('[data-workspace-policy="sample-workspace-main"]');return card.tagName==='ARTICLE'&&!card.classList.contains('ty-form-row')&&card.querySelector('.ty-workspace-policy-title')?.textContent==='样本 · 主工作区'&&card.querySelector('.ty-workspace-policy-path')?.textContent==='D:\\\\sample\\\\workspace-main'&&[...card.querySelectorAll('.ty-policy-chip')].map(el=>el.textContent).join('|')==='静默|热情度：high|上限 2'&&!card.innerText.includes('sample-workspace-main')&&!document.querySelector('[data-workspace-policies]').innerText.includes('sample-workspace-main')})()`)
  await click('编辑')
  await wait(`!!document.querySelector('[data-workspace-policy-editor]')`)
  await check('workspace policy editor exposes enabled, proactivity and limit overrides', `document.querySelector('[name="workspacePolicyWorkspaceId"]').tagName==='SELECT'&&document.querySelector('[name="workspacePolicyWorkspaceId"]').value==='sample-workspace-main'&&[...document.querySelector('[name="workspacePolicyWorkspaceId"]').options].some(o=>o.value==='sample-workspace-main'&&o.textContent.includes('样本 · 主工作区'))&&document.querySelector('[name="workspacePolicyEnabled"]').value==='false'&&document.querySelector('[name="workspacePolicyProactivity"]').value==='high'&&document.querySelector('[name="workspacePolicyMaxAutoCollabPerTask"]').value==='2'`)
  await check('workspace policy editor is a distinct nested panel with its own actions', `document.querySelector('[data-workspace-policy-editor]').classList.contains('ty-policy-editor')&&document.querySelector('[data-workspace-policy-editor] .ty-policy-editor-actions')?.querySelectorAll('button').length===2`)
  await click('取消')
  await evaluate(`(()=>{const s=document.querySelector('[name="reviewProvider"]');s.value='sample-second';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
 await wait(`document.querySelector('[name="reviewModel"]').value===''`)
 await check('changing provider resets model and replaces its catalog',`document.querySelector('[name="reviewModel"]').options[1].value==='sample-other'`)
   await check('archive concurrency defaults to one with no max-eight and the retired review gate is read only',`document.querySelector('[name="archiveConcurrency"]').value==='1'&&document.querySelector('[name="archiveConcurrency"]').min==='0'&&!document.querySelector('[name="archiveConcurrency"]').hasAttribute('max')&&document.querySelector('[name="legacyMaxConcurrent"]').readOnly&&document.querySelector('.ty-settings').innerText.includes('历史任务门禁已停用')&&document.querySelector('.ty-settings').innerText.includes('仅控制后台归档候选数')`)
 await evaluate(`(()=>{const s=document.querySelector('[name="reviewModel"]');s.value='sample-other';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
 await evaluate(`(()=>{const el=document.querySelector('[name="archiveConcurrency"]');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,'0');el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await click('保存设置')
 await wait(`document.body.innerText.includes('设置已保存。')`)
 await check('settings save sends the selected provider, model and preset',`fixture.calls.some(c=>c.endpoint==='settings/update'&&c.payload.patch.reviewProvider==='sample-second'&&c.payload.patch.reviewModel==='sample-other'&&c.payload.patch.reviewPreset==='dsh-stack')&&document.querySelector('[name="reviewPreset"]')?.options.length===2&&document.querySelector('[name="reviewPreset"]').value==='dsh-stack'`)
   await check('settings save persists archive zero and never submits the retired review gate',`fixture.calls.some(c=>c.endpoint==='settings/update'&&c.payload.patch.archiveConcurrency===0&&!Object.hasOwn(c.payload.patch,'maxConcurrent'))`)
  await evaluate(`(()=>{const el=document.querySelector('[name="archiveConcurrency"]');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,'12');el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
  await click('保存设置')
  await wait(`document.body.innerText.includes('设置已保存。')`)
   await check('settings accepts and persists archive concurrency above eight independently of review dispatch',`fixture.calls.some(c=>c.endpoint==='settings/update'&&c.payload.patch.archiveConcurrency===12)&&document.querySelector('[name="archiveConcurrency"]').value==='12'&&document.querySelector('[name="legacyMaxConcurrent"]').value==='0'`)
 await capture('desktop-settings-1440.png')
 await click('协作组件样本')
 await wait(`!!document.querySelector('.ty-task')`)
 await click('设置组件样本')
 await wait(`document.querySelectorAll('select').length>=8`)
 await check('reopening settings restores the acknowledged values',`document.querySelector('[name="reviewProvider"]').value==='sample-second'&&document.querySelector('[name="reviewModel"]').value==='sample-other'`)
 await evaluate(`fixture.control.errors['settings/update']='样本：设置保存失败'`)
 await click('保存设置')
 await wait(`document.querySelector('[role=alert]')?.innerText.includes('设置保存失败')`)
 await check('save errors never show a success notice',`![...document.querySelectorAll('[role=status]')].some(n=>n.innerText.includes('设置已保存'))`)
 await capture('desktop-settings-error-1440.png')
 await evaluate(`delete fixture.control.errors['settings/update'];fixture.control.errors.snapshot='样本：读取协作关系失败';fixture.mount()`)
 await wait(`document.querySelector('[role=alert]')?.innerText.includes('读取协作关系失败')`)
 await check('initial RPC error is visible and includes retry',`document.querySelector('[role=alert]').innerText.includes('重试')`)
 await capture('desktop-error-1440.png')
 await evaluate('delete fixture.control.errors.snapshot')
 await click('重试')
 await wait(`!!document.querySelector('.ty-task')`)
 await check('retry restores task data and clears the error',`!document.querySelector('[role=alert]')`)
 await evaluate(`fixture.control.errors.snapshot='样本：刷新暂时失败'`)
   await evaluate(`fixture.beforeRefreshLabels=[...document.querySelectorAll('.ty-task')].map(el=>el.innerText)`)
  await click('刷新')
 await wait(`document.querySelector('[role=alert]')?.innerText.includes('上次成功读取')`)
 await check('refresh error retains existing records',`JSON.stringify([...document.querySelectorAll('.ty-task')].map(el=>el.innerText))===JSON.stringify(fixture.beforeRefreshLabels)`)
 await evaluate(`delete fixture.control.errors.snapshot`)
 await click('重试')
 await wait(`!document.querySelector('[role=alert]')`)
 await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
 await evaluate('fixture.mount()')
 await wait(`!!document.querySelector('.ty-task')`)
 await check('narrow screen begins on task rail',`getComputedStyle(document.querySelector('.ty-main')).display==='none'`)
 await check('narrow task rail has no horizontal overflow',`document.documentElement.scrollWidth===390`)
 await capture('mobile-rail-390.png')
 await evaluate(`document.querySelector('.ty-task').click()`)
 await wait(`getComputedStyle(document.querySelector('.ty-rail')).display==='none'`)
 await check('narrow task selection reveals detail and inspector',`getComputedStyle(document.querySelector('.ty-main')).display!=='none'&&getComputedStyle(document.querySelector('.ty-inspector')).display!=='none'`)
 await check('narrow detail and long paths have no horizontal overflow',`document.documentElement.scrollWidth===390`)
 await capture('mobile-detail-390.png')
 await click('返回任务列表')
 await wait(`getComputedStyle(document.querySelector('.ty-main')).display==='none'`)
 await check('narrow back button restores task rail',`getComputedStyle(document.querySelector('.ty-rail')).display!=='none'`)
  await click('发起审查')
  await wait(`!!document.querySelector('#ty-source-workspace')&&document.querySelector('#ty-source-session')?.value==='sample-author'`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-source-workspace');s.value='sample-workspace-alt';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await wait(`document.querySelector('#ty-source-session').value==='sample-other-source'`)
  await check('mobile long source name and path do not overflow',`document.documentElement.scrollWidth===390&&document.querySelector('.ty-review-summary').innerText.includes('长名称触达与换行验收')`)
  await evaluate(`(()=>{const s=document.querySelector('#ty-target-mode');s.value='existing';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
  await check('mobile review dialog scrolls at fixed height with 44px controls and no overflow',`(()=>{const d=document.querySelector('.ty-create-dialog');return document.documentElement.scrollWidth===390&&d.clientHeight<=innerHeight&&Math.abs(d.getBoundingClientRect().height-Math.min(innerHeight*.84,840))<2&&d.scrollHeight>d.clientHeight&&[...d.querySelectorAll('select,button,input,textarea')].every(el=>el.getBoundingClientRect().height>=44||el.type==='checkbox')})()`)
  await check('mobile cascade is a single column with four cascade selects and one mode select',`getComputedStyle(document.querySelector('.ty-review-selectors')).gridTemplateColumns.split(' ').length===1&&document.querySelectorAll('.ty-review-selectors select').length===5`)
  await capture('mobile-create-390.png')
  await evaluate(`document.querySelector('[role=dialog]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
  await wait(`!document.querySelector('[role=dialog]')`)
  await click('设置组件样本')
 await wait(`!!document.querySelector('.ty-settings')`)
 await check('narrow settings have no horizontal overflow',`document.documentElement.scrollWidth===390`)
 await capture('mobile-settings-390.png')
 await evaluate(`fixture.control.errors['settings/get']='样本：设置读取失败';fixture.mount('settings.section')`)
 await wait(`document.querySelector('[role=alert]')?.innerText.includes('设置读取失败')`)
 await capture('mobile-settings-error-390.png')
 await check('settings read error includes a retry control',`document.querySelector('[role=alert]').innerText.includes('重试')`)
 await evaluate(`delete fixture.control.errors['settings/get']`)
 await click('重试')
 await wait(`document.querySelectorAll('select').length>=8`)
 await check('settings retry restores fields',`document.querySelectorAll('select').length>=8`)
 await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
  await evaluate(`fixture.mount('conversation.view','sample-unassigned-source')`)
  await wait(`document.querySelectorAll('.ty-task').length===fixture.tasks.length`)
  const cardsReadable = `(()=>{const rows=[...document.querySelectorAll('.ty-task')];return rows.length>=15&&rows.every((row,i)=>{const box=row.getBoundingClientRect(),title=row.querySelector('.ty-task-title').getBoundingClientRect(),relation=row.querySelector('.ty-task-relation').getBoundingClientRect(),meta=row.querySelector('.ty-task-meta').getBoundingClientRect(),style=getComputedStyle(row);return style.flexShrink==='0'&&box.height>=title.height+relation.height+meta.height+parseFloat(style.paddingTop)+parseFloat(style.paddingBottom)+15&&relation.top>=title.bottom+6&&meta.top>=relation.bottom+6&&(!i||rows[i-1].getBoundingClientRect().bottom+7<=box.top)})})()`
  await check('long list preserves content plus padding and last-row separation',cardsReadable)
  await evaluate(`document.querySelector('.ty-task-list').scrollTop=document.querySelector('.ty-task-list').scrollHeight`)
  await check('last task is scroll-reachable inside the bounded desktop list',`(()=>{const list=document.querySelector('.ty-task-list'),last=list.lastElementChild.getBoundingClientRect(),box=list.getBoundingClientRect();return list.scrollHeight>list.clientHeight&&last.bottom<=box.bottom+1&&last.top>=box.top})()`)
  await evaluate(`document.querySelector('.ty-task-list').scrollTop=0`)
  await capture('desktop-global-taskrail-1440.png')
  await evaluate(`fixture.scopeLabels=[...document.querySelectorAll('.ty-task')].map(row=>row.innerText);fixture.scopeSnapshotCount=fixture.calls.filter(c=>c.endpoint==='snapshot').length`)
  await click('当前会话')
  await wait(`!!document.querySelector('.ty-layout[data-empty-filter="true"]')`)
  await check('current-empty rail keeps both scope buttons and the center return action',`getComputedStyle(document.querySelector('.ty-rail')).display!=='none'&&document.querySelector('.ty-main').innerText.includes('返回所有会话')&&[...document.querySelectorAll('.ty-scope button')].some(row=>row.innerText==='所有会话')`)
  await capture('desktop-current-empty-1440.png')
  await click('所有会话')
  await wait(`document.querySelectorAll('.ty-task').length===fixture.tasks.length`)
  await check('empty-scope round trip restores the original global list without fetching',`JSON.stringify([...document.querySelectorAll('.ty-task')].map(row=>row.innerText))===JSON.stringify(fixture.scopeLabels)&&fixture.calls.filter(c=>c.endpoint==='snapshot').length===fixture.scopeSnapshotCount`)
  await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
  await check('light-theme task cards retain the same nonoverlapping geometry',cardsReadable)
  await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click();document.querySelector('[aria-label="切换同砚主题"]').click()`)
  await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
  await check('390px long task rail remains readable and has no horizontal overflow',`document.documentElement.scrollWidth===390&&${cardsReadable}`)
  await click('当前会话')
  await wait(`!!document.querySelector('.ty-layout[data-empty-filter="true"]')`)
     await check('390px empty scope leaves rail and return-all action visible',`(()=>{const button=document.querySelector('.ty-main>button'),rect=button.getBoundingClientRect();return getComputedStyle(document.querySelector('.ty-rail')).display!=='none'&&getComputedStyle(document.querySelector('.ty-main')).display==='block'&&document.querySelector('.ty-main').innerText.includes('返回所有会话')&&rect.width>rect.height&&rect.height>=44&&rect.height<100})()`)
   const returnGeometry=await evaluate(`(()=>{const button=document.querySelector('.ty-main>button'),rect=button.getBoundingClientRect();return {x:rect.x,y:rect.y,width:rect.width,height:rect.height,writingMode:getComputedStyle(button).writingMode,mainDisplay:getComputedStyle(document.querySelector('.ty-main')).display}})()`)
   measurements.find(row=>row.check==='390px empty scope leaves rail and return-all action visible').buttonRect=returnGeometry
  await capture('mobile-current-empty-390.png')
  await click('所有会话')
  await wait(`document.querySelectorAll('.ty-task').length===fixture.tasks.length`)
  await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
  await evaluate(`(()=>{const payload={requestId:'sample-old-pending-key',sourceSessionId:'sample-author',targetSessionId:'sample-reviewer',task:'样本原委托：读取失败后恢复',acceptance:'只能使用原请求键和完整载荷'};fixture.seedReview(payload,{taskId:'sample-preexisting-review',status:'queued'});sessionStorage.setItem('session-collab-pending-review',JSON.stringify(payload));fixture.oldPending=payload;fixture.oldFollowups=fixture.control.reviewFollowups;fixture.reviewCallsBefore=fixture.calls.filter(c=>c.endpoint==='review/create').length;fixture.control.pendingReadFailure=true})()`)
  await click('发起审查')
  await wait(`document.querySelector('[role=dialog]')?.innerText.includes('待核查请求不可读取')`)
  await check('temporary getItem failure blocks sending even when setItem still works',`(()=>{sessionStorage.setItem('sample-writable-storage','yes');return [...document.querySelectorAll('[role=dialog] textarea')].every(row=>row.disabled)&&fixture.calls.filter(c=>c.endpoint==='review/create').length===fixture.reviewCallsBefore})()`)
  await evaluate(`fixture.control.pendingReadFailure=false`)
  await click('重读待核查请求')
  await wait(`document.querySelector('[role=dialog]')?.innerText.includes('样本原委托：读取失败后恢复')`)
  await check('reread restores original payload in locked confirmation',`document.querySelector('[role=dialog]').innerText.includes('只能使用原请求键和完整载荷')&&!document.querySelector('[role=dialog]').innerText.includes('返回修改')&&JSON.parse(sessionStorage.getItem('session-collab-pending-review')).requestId==='sample-old-pending-key'`)
  await capture('desktop-restored-pending-1440.png')
  await evaluate(`fixture.control.errors['review/create']='样本：原委托回执仍未知';[...document.querySelectorAll('[role=dialog] button')].find(row=>row.textContent.includes('原请求键')).click()`)
  await wait(`document.querySelector('[role=dialog] [role=alert]')?.innerText.includes('原委托回执仍未知')`)
  await check('unknown response retains original key and locked payload in the same modal',`JSON.stringify(JSON.parse(sessionStorage.getItem('session-collab-pending-review')))===JSON.stringify(fixture.oldPending)&&!document.querySelector('[role=dialog]').innerText.includes('返回修改')`)
  await evaluate(`fixture.setSessionState('sample-reviewer','running');delete fixture.control.errors['review/create'];[...document.querySelectorAll('[role=dialog] button')].find(row=>row.textContent.includes('原请求键')).click()`)
  await wait(`!document.querySelector('[role=dialog]')`)
  await check('same-key retry succeeds despite busy target and creates no additional followup',`(()=>{const calls=fixture.calls.filter(c=>c.endpoint==='review/create').slice(-2);return calls.length===2&&calls.every(call=>JSON.stringify(call.payload)===JSON.stringify(fixture.oldPending))&&fixture.control.reviewFollowups===fixture.oldFollowups&&!sessionStorage.getItem('session-collab-pending-review')})()`)

   await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
   await evaluate(String.raw`(()=>{
    const now=new Date().toISOString(),old=new Date(Date.now()-90*86400000).toISOString();
    const base={requesterId:'sample-author',targetSessionId:'sample-reviewer',task:'产品样本审查范围',acceptance:'产品样本验收标准',createdAt:now,updatedAt:now};
    const rows=[
     {...base,id:'product-active',title:'产品样本 · 当前审查',status:'reviewing'},
     {...base,id:'product-queued',title:'产品样本 · 同一关系排队',status:'queued'},
     {...base,id:'product-done',title:'产品样本 · 完成报告',status:'completed',notificationStatus:'consumed',completedAt:now,events:[{type:'review',text:'产品样本：有事件的任务仍须展示完整报告',at:now}],result:{summary:'报告唯一检索 <script>literal report</script>',checks:[{command:'sample check',exitCode:0}],openIssues:['样本未决事项']}},
     {...base,id:'product-older',title:'产品样本 · 更早的报告',status:'completed',notificationStatus:'sent',completedAt:old,updatedAt:old,result:{summary:'九十天前的报告检索词'}},
     {...base,id:'product-cancelled',title:'产品样本 · 已取消',status:'cancelled',cancelledAt:now},
     {...base,id:'product-failed',title:'产品样本 · 异常任务',requesterId:'sample-global-author',targetSessionId:'sample-global-reviewer',status:'failed'},
     {...base,id:'product-pending',title:'产品样本 · 等待结果回传',targetSessionId:'sample-reviewer-b',status:'completed',notificationStatus:'pending',completedAt:now},
     {...base,id:'product-unknown',title:'产品样本 · 回传待核实',targetSessionId:'sample-global-reviewer',status:'completed',notificationStatus:'unknown',completedAt:now},
     {...base,id:'product-notify-failed',title:'产品样本 · 回传失败',requesterId:'sample-global-author',targetSessionId:'sample-global-reviewer',status:'completed',notificationStatus:'failed',notificationError:'样本：回传失败详情',completedAt:now},
     {...base,id:'product-waiting',title:'产品样本 · 等待核实',targetSessionId:'sample-reviewer-b',status:'waiting'},
     {...base,id:'product-archived',title:'产品样本 · 已归档审查报告',requesterId:'sample-other-source',targetSessionId:'sample-archived',status:'completed',notificationStatus:'sent',completedAt:now,result:{summary:'归档会话的原始报告'}}
    ];
    Object.assign(fixture.settings,{archiveConcurrency:1,defaultView:'relationships',showStats:true,moveCompletedToHistory:true,moveCancelledToHistory:true,autoArchiveEnabled:true,temporaryArchiveMinutes:30,reusedArchiveHours:24,pinnedCollaborations:[],historyRetentionDays:0});
    localStorage.setItem('session-collab-theme','night');fixture.setSessionState('sample-reviewer','idle');fixture.replaceTasks(rows);fixture.mount();
   })()`)
   await wait(`document.querySelector('.ty-layout')?.dataset.view==='relationships'&&document.querySelectorAll('.ty-task').length===4`)
   await check('product defaults fold seven current tasks into four source-reviewer relationship cards',`document.querySelectorAll('.ty-relationship').length===4&&document.querySelector('.ty-task[data-task-id="product-active"] [data-completed-count]').innerText==='2'&&document.querySelector('.ty-task[data-task-id="product-active"]').innerText.includes('样本 · 主开发 → 样本 · 审查会话')&&document.querySelector('.ty-task[data-task-id="product-active"] .ty-task-relation').innerText.includes('当前审查')`)
   await check('product statistics distinguish running queued exceptions and today completions',`[['running','1'],['queued','1'],['attention','5'],['completedToday','5']].every(([key,value])=>document.querySelector('[data-stat="'+key+'"] dd').innerText===value)`)
   await capture('product-relationships-1440.png')
   await evaluate(`document.querySelector('[data-task-id="product-active"]').click()`)
   await check('relationship detail exposes five tasks without duplicating its relationship card',`document.querySelectorAll('.ty-relation-task-list button').length===5&&document.querySelectorAll('.ty-task').length===4`)
   await click('逐任务')
   await wait(`document.querySelectorAll('.ty-task').length===7`)
   await check('task perspective keeps completed pending unknown failed notifications and waiting tasks current',`['product-failed','product-pending','product-unknown','product-notify-failed','product-waiting'].every(id=>document.querySelector('.ty-task[data-task-id="'+id+'"]'))&&!document.querySelector('.ty-task[data-task-id="product-done"]')&&!document.querySelector('.ty-task[data-task-id="product-cancelled"]')`)
   await evaluate(`document.querySelector('[data-task-id="product-notify-failed"]').click()`)
   await check('notification failure remains actionable and displays the recorded error',`document.querySelector('.ty-inspector').innerText.includes('结果回传失败')&&document.querySelector('.ty-inspector').innerText.includes('样本：回传失败详情')`)
   await evaluate(`document.querySelectorAll('.ty-areas button')[1].click()`)
   await wait(`document.querySelectorAll('.ty-task').length===4`)
   await check('history contains completed cancelled and archived reports but no unfinished notification',`['product-done','product-older','product-cancelled','product-archived'].every(id=>document.querySelector('.ty-task[data-task-id="'+id+'"]'))&&!document.querySelector('.ty-task[data-task-id="product-pending"]')`)
   await click('清理旧异常记录')
   await wait(`document.querySelector('.ty-notice')?.innerText.includes('发现 2 条可清理记录')`)
   await check('stale cleanup preview sends dryRun',`fixture.calls.filter(c=>c.endpoint==='task/cleanup-stale').at(-1).payload.dryRun===true`)
   await check('stale cleanup first shows a candidate count and short IDs without deleting',`document.querySelector('.ty-notice')?.innerText.includes('sample-stale')===true`)
   await click('确认清理预览记录')
   await wait(`document.querySelector('.ty-notice')?.innerText.includes('已清理 2 条、保留 0 条')`)
   await check('stale cleanup requires the second confirmation and reports removed and retained counts',`fixture.calls.filter(c=>c.endpoint==='task/cleanup-stale').at(-1).payload.confirm===true&&fixture.calls.filter(c=>c.endpoint==='task/cleanup-stale').at(-1).payload.candidateIds.length===2`)
   // 1.8.2: 清理历史档案（与「清理旧异常记录」分离）与回收站/撤销/恢复
   await click('清理历史档案')
   await wait(`!!document.querySelector('[data-archive-cleanup-panel="true"]')`)
   await wait(`document.querySelector('[data-archive-trash="true"]')?.innerText.includes('回收站为空')`)
   await check('archive cleanup is a separate entry from stale cleanup and names the protected scope',`!!document.querySelector('[data-cleanup-stale="true"]')&&!!document.querySelector('[data-archive-cleanup="true"]')&&document.querySelector('[data-archive-cleanup-panel="true"]').innerText.includes('固定协作')&&document.querySelector('[data-archive-cleanup-panel="true"]').innerText.includes('角色会话')&&document.querySelector('[data-archive-cleanup-panel="true"]').innerText.includes('经纬链接')&&document.querySelector('[data-archive-protected="true"]').innerText.includes('不能通过勾选放开')&&!document.querySelector('[data-archive-cleanup-panel="true"] input[name*="pinned"]')`)
   await check('opening archive cleanup reads the trash list through trash-list',`fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.action==='trash-list').length>=1`)
   await click('预览清理范围')
   await wait(`!!document.querySelector('[data-archive-preview-result="true"]')`)
   await check('archive cleanup preview sends only dryRun and the server-validated scope',`(()=>{const c=fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.dryRun===true).at(-1);return c.payload.scope.kind==='all'&&JSON.stringify(Object.keys(c.payload).sort())===JSON.stringify(['dryRun','scope'])})()`)
   await check('archive cleanup preview shows exact count, distribution, protected and skipped summary',`(()=>{const t=document.querySelector('[data-archive-preview-result="true"]').innerText;return t.includes('将清理 2 条')&&t.includes('受保护 2 条')&&t.includes('固定协作 1')&&t.includes('角色会话 1')})()`)
   await check('archive cleanup preview renders the server dateDistribution',`(()=>{const t=document.querySelector('[data-archive-date-distribution="true"]');return !!t&&t.innerText.includes('日期分布')&&t.innerText.includes('2026-10-01 2 条')})()`)
   await check('archive cleanup confirm button names the exact count',`document.querySelector('[data-archive-confirm="true"]').innerText.includes('确认清理 2 条')`)
   await click('确认清理 2 条')
   await wait(`!!document.querySelector('[data-archive-result="true"]')`)
   await check('archive cleanup confirm sends previewToken with confirm expectedCount and scope',`(()=>{const c=fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.confirm===true).at(-1);return c.payload.previewToken==='preview-token-1'&&c.payload.expectedCount===2&&c.payload.scope.kind==='all'&&JSON.stringify(Object.keys(c.payload).sort())===JSON.stringify(['confirm','expectedCount','previewToken','scope'])})()`)
   await check('archive cleanup result shows removed, retained, backup path and undo entry',`(()=>{const t=document.querySelector('[data-archive-result="true"]').innerText;return t.includes('已清理 2 条')&&t.includes('保留 5 条')&&t.includes('cleanup-sample-1.ndjson')&&!!document.querySelector('[data-archive-undo="true"]')})()`)
   await wait(`!!document.querySelector('[data-trash-task="sample-archive-a"]')`)
   await check('trash list shows only sanitized fields and a restore entry per item',`(()=>{const item=document.querySelector('[data-trash-task="sample-archive-a"]');const trash=document.querySelector('[data-archive-trash="true"]').innerText;return !!item&&!!document.querySelector('[data-trash-restore="sample-archive-a"]')&&item.innerText.includes('sample-a')&&!trash.includes('样本任务')&&!trash.includes('产品样本审查范围')})()`)
   await click('恢复')
   await wait(`document.querySelector('.ty-notice')?.innerText.includes('已恢复 1 条')`)
   await check('per-item trash restore sends taskId to task/archive-restore',`(()=>{const c=fixture.calls.filter(c=>c.endpoint==='task/archive-restore').at(-1);return c.payload.taskId==='sample-archive-a'&&JSON.stringify(Object.keys(c.payload))===JSON.stringify(['taskId'])})()`)
   await click('撤销本次清理（恢复本批）')
   await wait(`document.querySelector('.ty-notice')?.innerText.includes('已恢复 2 条')`)
   await check('archive undo sends batchId to task/archive-restore and reports restoredTaskIds',`(()=>{const c=fixture.calls.filter(c=>c.endpoint==='task/archive-restore').at(-1);return c.payload.batchId==='cleanup-sample-1'&&JSON.stringify(Object.keys(c.payload))===JSON.stringify(['batchId'])})()`)
   await wait(`document.querySelector('[data-archive-trash="true"]')?.innerText.includes('回收站为空')`)
   await evaluate(`document.querySelector('[data-archive-scope="older-than"]').click()`)
   await wait(`!!document.querySelector('[data-archive-days="true"]')`)
   await evaluate(`(()=>{const el=document.querySelector('[data-archive-days="true"]');Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,'45');el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
   await click('预览清理范围')
   await wait(`fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.dryRun===true).at(-1).payload.scope.kind==='older-than'`)
   await check('older-than scope sends the integer day count validated by the server',`JSON.stringify(fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.dryRun===true).at(-1).payload)===JSON.stringify({dryRun:true,scope:{kind:'older-than',days:45}})`)
   await evaluate(`document.querySelector('[data-archive-scope="statuses"]').click()`)
   await wait(`!!document.querySelector('[data-archive-status="failed"]')`)
   await evaluate(`document.querySelector('[data-archive-status="failed"]').click()`)
   await click('预览清理范围')
   await wait(`fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.dryRun===true).at(-1).payload.scope.kind==='statuses'`)
   await check('status-list scope sends only the selected deletable statuses',`JSON.stringify(fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.dryRun===true).at(-1).payload)===JSON.stringify({dryRun:true,scope:{kind:'statuses',statuses:['failed']}})`)
   await check('390px and desktop archive cleanup panel has no horizontal overflow',`document.documentElement.scrollWidth<=document.documentElement.clientWidth`)
   // 清空回收站必须二次确认：第一次点击只进入确认态，不发请求；第二次点击才发送。
   await evaluate(`fixture.control.archiveTrash={version:1,batches:[{batchId:'cleanup-expired-1',deletedAt:'2026-12-20T12:00:00.000Z',retainedUntil:'2026-12-27T12:00:00.000Z',expired:true,scope:{kind:'all'},backupPath:'sample-backups/cleanup-expired-1.ndjson',items:[{taskId:'sample-expired-a',status:'completed',requesterId:'sample-author',targetSessionId:'sample-reviewer',updatedAt:'2026-10-01T00:00:00.000Z'}]}],total:1,expiredCount:1,now:'2026-12-30T12:00:00.000Z'}`)
   await evaluate(`document.querySelector('[data-trash-refresh="true"]').click()`)
   await wait(`document.querySelector('[data-trash-purge="true"]')?.innerText.includes('仅清空已过期 1 条')&&!document.querySelector('[data-trash-purge="true"]').disabled`)
   const beforePurge = await evaluate(`fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.action==='purge-expired'&&c.payload.confirm===true).length`)
   await evaluate(`document.querySelector('[data-trash-purge="true"]').click()`)
   await wait(`!!document.querySelector('[data-trash-purge-confirm="true"]')`)
   await check('first click on purge-expired only shows an explicit confirmation and sends no request',`!!document.querySelector('[data-trash-purge-confirm="true"]')&&document.querySelector('[data-trash-purge-confirm="true"]').innerText.includes('确认清空回收站中已过期的 1 条记录')&&document.querySelector('[data-trash-purge="true"]').innerText.includes('确认清空已过期 1 条')&&fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.action==='purge-expired'&&c.payload.confirm===true).length===${beforePurge}`)
   await evaluate(`document.querySelector('[data-trash-purge="true"]').click()`)
   await wait(`fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.action==='purge-expired'&&c.payload.confirm===true).length===${beforePurge + 1}`)
   await check('second confirmation sends purge-expired with exact expectedCount',`(()=>{const c=fixture.calls.filter(c=>c.endpoint==='task/archive-cleanup'&&c.payload.action==='purge-expired'&&c.payload.confirm===true).at(-1);return c.payload.expectedCount===1&&JSON.stringify(Object.keys(c.payload).sort())===JSON.stringify(['action','confirm','expectedCount'])})()`)
   await wait(`document.querySelector('.ty-notice')?.innerText.includes('已清空过期条目 1 条')`)
   await evaluate(`fixture.control.archiveTrash={version:1,batches:[],total:0,expiredCount:0,now:'2026-12-30T12:00:00.000Z'};document.querySelector('[data-trash-refresh="true"]').click()`)
   await wait(`document.querySelector('[data-archive-trash="true"]')?.innerText.includes('回收站为空')`)
   for(const [name,label] of [['宣纸青墨','paper'],['烟青磨砂','mist'],['墨蓝书房','night']]){
    await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
    await wait(`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('${name}')`)
    await check('archive cleanup panel stays opaque in theme '+label,`getComputedStyle(document.querySelector('.ty-archive-cleanup')).backgroundColor!=='rgba(0, 0, 0, 0)'&&getComputedStyle(document.querySelector('.ty-archive-cleanup')).backgroundColor!=='transparent'`)
   }
   await evaluate(`localStorage.setItem('session-collab-theme','night')`)
   await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
   await evaluate(`fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')`)
   await evaluate(`document.querySelectorAll('.ty-areas button')[1].click()`)
   await wait(`document.querySelector('.ty-history-note')!==null`)
   await click('清理历史档案')
   await wait(`!!document.querySelector('[data-archive-cleanup-panel="true"]')`)
   await check('390px archive cleanup panel keeps no horizontal overflow and 44px touch targets',`document.documentElement.scrollWidth===390&&document.querySelector('.ty-archive-cleanup').getBoundingClientRect().width<=390&&[...document.querySelectorAll('.ty-archive-cleanup button')].every(b=>b.getBoundingClientRect().height>=44)`)
   await capture('archive-cleanup-390.png')
   await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
   await evaluate(`fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')`)
   await evaluate(`document.querySelectorAll('.ty-areas button')[1].click()`)
   await wait(`!!document.querySelector('.ty-history-note')`)
   await click('逐任务')
   await wait(`document.querySelectorAll('.ty-task').length===4`)
   const fillProduct = async (selector,value) => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
   await fillProduct('.ty-search','报告唯一检索')
   await wait(`document.querySelectorAll('.ty-task').length===1`)
   await evaluate(`document.querySelector('.ty-task').click()`)
   await check('history search finds report text and the actual report renders beside recorded events as literal text',`document.querySelector('.ty-report').innerText.includes('报告唯一检索 <script>literal report</script>')&&!document.querySelector('.ty-report script')&&document.querySelector('.ty-timeline').innerText.includes('有事件的任务')&&document.querySelector('.ty-report').innerText.includes('退出码：0')`)
   await capture('product-history-report-1440.png')
   await click('再委派')
   await wait(`document.querySelector('#ty-source-session')?.value==='sample-author'&&document.querySelector('#ty-target-session')?.value==='sample-reviewer'`)
   await check('history redelegation prefills original source reviewer scope and acceptance',`document.querySelectorAll('[role=dialog] textarea')[0].value==='产品样本审查范围'&&document.querySelectorAll('[role=dialog] textarea')[1].value==='产品样本验收标准'&&document.querySelector('#ty-target-mode').value==='existing'`)
   await evaluate(`document.querySelector('[role=dialog]').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`)
   await fillProduct('.ty-search','')
   await wait(`document.querySelectorAll('.ty-task').length===4`)
   await evaluate(`fixture.setSession('sample-archived',{archived:true,selectable:true,unavailableReason:''});document.querySelector('[data-task-id="product-archived"]').click()`)
   await click('再委派')
   await wait(`document.querySelector('#ty-target-session')?.value==='sample-archived'`)
   await check('recoverable archived reviewer stays selectable for backend restoration on redelegation',`document.querySelector('#ty-source-session').value==='sample-other-source'&&document.querySelector('#ty-target-session').value==='sample-archived'&&!document.querySelector('#ty-target-session option[value="sample-archived"]').disabled`)
   await click('核对审查委托')
   await click('确认委派已有对话')
   await wait(`!document.querySelector('[role=dialog]')`)
   await check('archived-history redelegation uses the existing review RPC with a fresh request key and original principals',`(()=>{const call=fixture.calls.filter(c=>c.endpoint==='review/create').at(-1);return call.payload.sourceSessionId==='sample-other-source'&&call.payload.targetSessionId==='sample-archived'&&call.payload.task==='产品样本审查范围'&&call.payload.requestId!=='sample-old-pending-key'&&fixture.tasks.some(row=>row.id==='product-archived'&&row.result.summary==='归档会话的原始报告')})()`)
   await evaluate(`fixture.replaceTasks(fixture.tasks.filter(row=>!row.id.startsWith('sample-created-')));fixture.mount()`)
   await wait(`document.querySelector('.ty-layout')?.dataset.area==='current'&&document.querySelectorAll('.ty-task').length===4&&!!document.querySelector('[data-task-id="product-active"]')`)
   await evaluate(`document.querySelector('[data-task-id="product-failed"]').click()`)
   await check('other requester context exposes no pin or unpin control',`![...document.querySelectorAll('.ty-inspector button')].some(b=>['固定协作','取消固定'].includes(b.textContent.trim()))`)
   await evaluate(`document.querySelector('[data-task-id="product-active"]').click();fixture.control.errors['relationship/action']='产品样本：固定保存失败'`)
   await click('固定协作')
   await wait(`document.querySelector('[role=alert]')?.innerText.includes('固定保存失败')`)
   await check('pin failure does not fabricate a fixed relationship',`fixture.settings.pinnedCollaborations.length===0&&[...document.querySelectorAll('.ty-inspector button')].some(b=>b.textContent.trim()==='固定协作')`)
   await evaluate(`delete fixture.control.errors['relationship/action']`)
   await click('固定协作')
   await wait(`fixture.settings.pinnedCollaborations.length===1&&[...document.querySelectorAll('.ty-inspector button')].some(b=>b.textContent.trim()==='取消固定')`)
   await check('pin writes the exact stable relationship key to persistent server settings',`fixture.settings.pinnedCollaborations[0]===JSON.stringify(['sample-author','sample-reviewer'])&&fixture.calls.some(c=>c.endpoint==='relationship/action'&&c.payload.taskId==='product-active'&&c.payload.sourceSessionId==='sample-author'&&c.payload.action==='pin')`)
   await evaluate(`document.querySelectorAll('.ty-areas button')[2].click()`)
   await wait(`document.querySelector('.ty-layout')?.dataset.area==='pinned'&&document.querySelectorAll('.ty-task').length===1`)
   await check('fixed entry groups its current and historical work and states the no-auto-archive policy',`document.querySelector('.ty-pinned-note').innerText.includes('不会自动归档')&&document.querySelectorAll('.ty-relation-task-list button').length===5`)
   await capture('product-pinned-1440.png')
   await evaluate('location.reload()')
   await wait(`!!window.fixture&&document.querySelectorAll('.ty-task').length===4`)
   await evaluate(`document.querySelectorAll('.ty-areas button')[2].click()`)
   await wait(`document.querySelectorAll('.ty-task').length===1`)
   await check('fixed relationship survives an actual page reload through acknowledged settings',`fixture.settings.pinnedCollaborations.length===1&&document.querySelector('[data-completed-count]').innerText==='2'`)
   await evaluate(`fixture.mount('settings.section', null)`)
   await wait(`!!document.querySelector('[name="temporaryArchiveMinutes"]')`)
   await check('settings page no longer mixes pinned relationship management into settings',`!document.querySelector('.ty-pins')&&fixture.settings.pinnedCollaborations.length===1`)
   await check('global settings explains it has no bound conversation instead of showing an unknown workspace id',`!document.querySelector('[data-current-workspace-policy]')&&document.querySelector('[data-workspace-policies]')?.innerText.includes('当前从全局设置打开')`)
   await evaluate(`fixture.mount()`)
   await wait(`!!document.querySelector('.ty-layout')`)
   await click('设置')
   await wait(`!!document.querySelector('[name="temporaryArchiveMinutes"]')`)
   await check('settings page displays the release version', `document.querySelector('.ty-settings')?.innerText.includes('同砚 v1.0.8')`)
   await check('session runtime defaults are new controls while legacy permission toggles are read-only', `document.querySelector('[name="sessionDefaultSubagents"]').checked&&document.querySelector('[name="sessionDefaultPermissionPreset"]').value==='danger-full-access'&&document.querySelector('[name="reviewFullAccess"]').disabled&&document.querySelector('[name="reviewSubagents"]').disabled&&document.querySelector('[name="reviewFullAccess"]').checked&&document.querySelector('[name="reviewSubagents"]').checked`)
   await check('route pool provider and model selects come from the host catalog', `(()=>{const p=document.querySelector('[name="routePoolProvider"]'),m=document.querySelector('[name="routePoolModel"]');return [...p.options].map(o=>o.value).join(',')==='sample-local,sample-second'&&[...p.options].map(o=>o.textContent).join('|')==='样本供应商 A（sample-local）|样本供应商 B（sample-second）'&&m.value==='sample-review'&&[...m.options].map(o=>o.value).join(',')==='sample-review'&&m.options[0].textContent==='样本审查模型'})()`)
   await evaluate(`(()=>{const s=document.querySelector('[name="routePoolProvider"]');s.value='sample-second';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await wait(`document.querySelector('[name="routePoolModel"]')?.value==='sample-other'`)
   await check('changing route pool provider loads that provider models', `(()=>{const m=document.querySelector('[name="routePoolModel"]');return m.options.length===1&&m.options[0].value==='sample-other'&&m.options[0].textContent==='样本模型 B'})()`)
   await evaluate(`(()=>{const s=document.querySelector('[name="routePoolProvider"]');s.value='sample-local';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await wait(`document.querySelector('[name="routePoolModel"]')?.value==='sample-review'`)
   await evaluate(`document.querySelector('.ty-route-pool-add').click()`)
   await wait(`document.querySelectorAll('[data-route-pool-item]').length===1`)
   await check('adding the selected catalog route shows a readable name and exact route value', `document.querySelector('[data-route-pool-item="0"]').dataset.route==='sample-local/sample-review'&&document.querySelector('[data-route-pool-item="0"] .ty-route-pool-copy strong').textContent==='样本供应商 A / 样本审查模型'&&!document.querySelector('[data-route-pool-item="0"] .ty-route-unavailable')`)
   await check('already selected route disables adding a duplicate', `document.querySelector('.ty-route-pool-add').disabled===true`)
   await evaluate(`(()=>{const s=document.querySelector('[name="routePoolProvider"]');s.value='sample-second';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await wait(`document.querySelector('[name="routePoolModel"]')?.value==='sample-other'&&document.querySelector('.ty-route-pool-add').disabled===false`)
   await evaluate(`document.querySelector('.ty-route-pool-add').click()`)
   await wait(`document.querySelectorAll('[data-route-pool-item]').length===2`)
   await check('second catalog route is appended in selection order with its readable name', `[...document.querySelectorAll('[data-route-pool-item]')].map(el=>el.dataset.route).join(',')==='sample-local/sample-review,sample-second/sample-other'&&document.querySelector('[data-route-pool-item="1"] .ty-route-pool-copy strong').textContent==='样本供应商 B / 样本模型 B'`)
   await check('route move controls disable at the list boundaries', `document.querySelector('[data-route-pool-item="0"] [data-route-move="up"]').disabled&&document.querySelector('[data-route-pool-item="1"] [data-route-move="down"]').disabled&&!document.querySelector('[data-route-pool-item="0"] [data-route-move="down"]').disabled&&!document.querySelector('[data-route-pool-item="1"] [data-route-move="up"]').disabled`)
   await evaluate(`document.querySelector('[data-route-pool-item="0"] [data-route-move="down"]').click()`)
   await wait(`[...document.querySelectorAll('[data-route-pool-item]')].map(el=>el.dataset.route).join(',')==='sample-second/sample-other,sample-local/sample-review'`)
   await check('moving a route updates visual order and readable labels', `document.querySelector('[data-route-pool-item="0"] strong').textContent==='样本供应商 B / 样本模型 B'&&document.querySelector('[data-route-pool-item="1"] strong').textContent==='样本供应商 A / 样本审查模型'`)
   await check('advanced textarea stays synchronized with reordered routes', `document.querySelector('.ty-route-pool-advanced').open===false&&document.querySelector('[name="routePool"]').value==='sample-second/sample-other\\nsample-local/sample-review'`)
   await evaluate(`document.querySelector('.ty-route-pool-advanced summary').click()`)
   await wait(`document.querySelector('.ty-route-pool-advanced').open===true`)
   await fillProduct('[name="routePool"]','sample-local/sample-review\nlegacy-vendor/legacy-model\nsample-second/sample-other')
   await wait(`document.querySelectorAll('[data-route-pool-item]').length===3`)
   await check('advanced manual edits sync to the ordered list and keep unavailable historical entries', `[...document.querySelectorAll('[data-route-pool-item]')].map(el=>el.dataset.route).join(',')==='sample-local/sample-review,legacy-vendor/legacy-model,sample-second/sample-other'&&document.querySelector('[data-route-pool-item="1"] strong').textContent==='legacy-vendor/legacy-model'&&document.querySelector('[data-route-pool-item="1"] .ty-route-unavailable')?.textContent==='当前目录不可用'&&!document.querySelector('[data-route-pool-item="0"] .ty-route-unavailable')&&!document.querySelector('[data-route-pool-item="2"] .ty-route-unavailable')`)
   await click('保存设置')
   await wait(`document.querySelector('.ty-settings [role=status]')?.innerText.includes('设置已保存')`)
   await check('saving sends routePool in the displayed order and preserves the unavailable historical route', `(()=>{const last=fixture.calls.filter(c=>c.endpoint==='settings/update').at(-1);return JSON.stringify(last.payload.patch.routePool)===JSON.stringify(['sample-local/sample-review','legacy-vendor/legacy-model','sample-second/sample-other'])})()`)
   await evaluate(`document.querySelector('[data-route-pool-item="1"] [data-route-remove]').click()`)
   await wait(`document.querySelectorAll('[data-route-pool-item]').length===2`)
   await check('deleting the unavailable entry leaves the remaining routes and manual text in order', `[...document.querySelectorAll('[data-route-pool-item]')].map(el=>el.dataset.route).join(',')==='sample-local/sample-review,sample-second/sample-other'&&document.querySelector('[name="routePool"]').value==='sample-local/sample-review\\nsample-second/sample-other'`)
   for (const [theme, surface] of [['paper','rgb(250, 248, 241)'],['mist','rgb(241, 245, 243)'],['night','rgb(28, 48, 56)']]) {
     await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
     await wait(`document.querySelector('.ty-root').dataset.theme==='${theme}'`)
     await check(theme+' settings cards and quiet controls follow the theme with readable contrast', `(()=>{const surface='${surface}';if(getComputedStyle(document.querySelector('.ty-workspace-policy-card')).backgroundColor!==surface||getComputedStyle(document.querySelector('.ty-route-pool-item')).backgroundColor!==surface)return false;const lum=c=>{const a=c.slice(c.indexOf('(')+1,-1).split(',').slice(0,3).map(Number).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*a[0]+.7152*a[1]+.0722*a[2]};const bg=el=>{while(el){const c=getComputedStyle(el).backgroundColor;const n=c.slice(c.indexOf('(')+1,-1).split(',').map(Number);if(n.length>=3&&(n.length<4||n[3]>0))return c;el=el.parentElement}return 'rgb(0, 0, 0)'};const ratio=(a,b)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)};return ['.ty-current-workspace-policy','.ty-workspace-policy-title','.ty-workspace-policy-path','.ty-policy-chip','.ty-button-quiet','.ty-policy-add','.ty-route-pool-copy strong'].every(s=>{const es=[...document.querySelectorAll(s)].filter(e=>e.getClientRects().length);return es.length>0&&es.every(e=>ratio(getComputedStyle(e).color,bg(e))>=4.5)})})()`)
   }
   await evaluate(`if(document.querySelector('[data-group="history-runtime"]').dataset.expanded==='true')document.querySelector('[data-group-toggle="history-runtime"]').click()`)
   await wait(`document.querySelector('[data-group="history-runtime"]').dataset.expanded==='false'`)
   await check('collapsed history group keeps its required controls mounted and focusable', `(()=>{const g=document.querySelector('[data-group="history-runtime"]');const input=g.querySelector('[name="temporaryArchiveMinutes"]');if(g.dataset.expanded!=='false'||!input||!input.required)return false;input.focus();return document.activeElement===input})()`)
   await fillProduct('[name="temporaryArchiveMinutes"]','-1')
   await evaluate(`fixture.invalidSaveCalls=fixture.calls.filter(c=>c.endpoint==='settings/update').length;document.querySelector('form').requestSubmit()`)
   await wait(`document.querySelector('[data-group="history-runtime"]').dataset.expanded==='true'`)
   await check('native settings form blocks an invalid archive timeout, expands the collapsed group, focuses the first invalid control and shows an alert without sending RPC', `!document.querySelector('[name="temporaryArchiveMinutes"]').validity.valid&&document.querySelector('[data-group="history-runtime"]').dataset.expanded==='true'&&document.querySelector('[data-group-toggle="history-runtime"]').getAttribute('aria-expanded')==='true'&&document.activeElement===document.querySelector('[name="temporaryArchiveMinutes"]')&&[...document.querySelectorAll('.ty-settings [role=alert]')].some(n=>n.innerText.includes('必填或无效'))&&fixture.calls.filter(c=>c.endpoint==='settings/update').length===fixture.invalidSaveCalls`)
   await fillProduct('[name="temporaryArchiveMinutes"]','0')
   await fillProduct('[name="archiveConcurrency"]','-1')
   await evaluate(`document.querySelector('form').requestSubmit()`)
   await check('native archive concurrency control rejects negative values without sending settings RPC',`!document.querySelector('[name="archiveConcurrency"]').validity.valid&&fixture.calls.filter(c=>c.endpoint==='settings/update').length===fixture.invalidSaveCalls`)
   await fillProduct('[name="archiveConcurrency"]','0')

   await click('保存设置')
   await wait(`document.querySelector('.ty-settings [role=status]')?.innerText.includes('设置已保存')`)
   await check('archive timeouts accept and persist zero as zero wait while legacy reuse field is read-only',`fixture.settings.archiveConcurrency===0&&fixture.settings.temporaryArchiveMinutes===0&&fixture.settings.reusedArchiveHours===24&&document.querySelector('[name="temporaryArchiveMinutes"]').min==='0'&&document.querySelector('[name="reusedArchiveHours"]').disabled&&document.querySelector('[name="reusedArchiveHours"]').readOnly`)
   await fillProduct('[name="archiveConcurrency"]','3')
   await fillProduct('[name="temporaryArchiveMinutes"]','45')
   await evaluate(`if(!document.querySelector('.ty-route-pool-advanced').open)document.querySelector('.ty-route-pool-advanced summary').click()`)
   await fillProduct('[name="routePool"]','sample-local/sample-review\nsample-second/sample-other')
   await fillProduct('[name="historyRetentionDays"]','7')
   await evaluate(`(()=>{const select=document.querySelector('.ty-settings select[name="defaultView"]');select.value='tasks';select.dispatchEvent(new Event('change',{bubbles:true}));const preset=document.querySelector('[name="sessionDefaultPermissionPreset"]');preset.value='workspace-write';preset.dispatchEvent(new Event('change',{bubbles:true}));const rolePreset=document.querySelector('[name="roleOverridePermission:review"]');rolePreset.value='danger-full-access';rolePreset.dispatchEvent(new Event('change',{bubbles:true}));const roleSub=document.querySelector('[name="roleOverrideSubagents:develop"]');roleSub.value='false';roleSub.dispatchEvent(new Event('change',{bubbles:true}));for(const name of ['显示全局统计','完成后立即移入历史','取消后立即移入历史','自动归档空闲审查会话','新会话默认启用子代理']){const label=[...document.querySelectorAll('.ty-settings label')].find(el=>el.textContent.includes(name));if(label.querySelector('input').checked)label.querySelector('input').click()}})()`)
   await click('保存设置')
   await wait(`document.querySelector('.ty-settings [role=status]')?.innerText.includes('设置已保存')`)
   await check('all new flat settings persist together with fixed relations',`(()=>{const s=fixture.settings;return s.archiveConcurrency===3&&s.defaultView==='tasks'&&!s.showStats&&!s.moveCompletedToHistory&&!s.moveCancelledToHistory&&!s.autoArchiveEnabled&&s.temporaryArchiveMinutes===45&&s.reusedArchiveHours===24&&s.historyRetentionDays===7&&s.pinnedCollaborations.length===1&&!Object.hasOwn(s,'reviewFullAccess')&&!Object.hasOwn(s,'reviewSubagents')&&!Object.hasOwn(s,'spawnPermissionPreset')&&s.sessionDefaults?.permissionPreset==='workspace-write'&&s.sessionDefaults?.subagents===false&&s.roleOverrides?.review?.permissionPreset==='danger-full-access'&&s.roleOverrides?.develop?.subagents===false&&JSON.stringify(s.routePool)===JSON.stringify(['sample-local/sample-review','sample-second/sample-other'])})()`)
   await capture('product-settings-1440.png')
   await click('返回协作')
   await evaluate(`fixture.mount()`)
   await wait(`document.querySelector('.ty-layout')?.dataset.view==='tasks'&&document.querySelectorAll('.ty-task').length===11`)
   await check('saved view stats and history switches affect the reopened collaboration pane',`!document.querySelector('.ty-stats')&&document.querySelectorAll('.ty-task').length===11`)
   await click('设置')
   await wait(`!!document.querySelector('[name="temporaryArchiveMinutes"]')`)
   await check('reopened settings restore every acknowledged numeric value and boolean',`document.querySelector('[name="archiveConcurrency"]').value==='3'&&document.querySelector('[name="temporaryArchiveMinutes"]').value==='45'&&document.querySelector('[name="reusedArchiveHours"]').value==='24'&&document.querySelector('[name="historyRetentionDays"]').value==='7'&&document.querySelector('.ty-settings select[name="defaultView"]').value==='tasks'&&document.querySelector('[name="routePool"]').value==='sample-local/sample-review\\nsample-second/sample-other'&&document.querySelector('[name="sessionDefaultPermissionPreset"]').value==='workspace-write'&&!document.querySelector('[name="sessionDefaultSubagents"]').checked&&document.querySelector('[name="roleOverridePermission:review"]').value==='danger-full-access'&&document.querySelector('[name="roleOverrideSubagents:develop"]').value==='false'&&document.querySelector('[name="reviewFullAccess"]').checked&&document.querySelector('[name="reviewSubagents"]').checked&&document.querySelector('[name="reviewFullAccess"]').disabled&&document.querySelector('[name="reviewSubagents"]').disabled`)
   await evaluate(`(()=>{const select=document.querySelector('.ty-settings select[name="defaultView"]');select.value='relationships';select.dispatchEvent(new Event('change',{bubbles:true}));const preset=document.querySelector('[name="sessionDefaultPermissionPreset"]');preset.value='danger-full-access';preset.dispatchEvent(new Event('change',{bubbles:true}));for(const id of ['review','develop']){const rp=document.querySelector('[name="roleOverridePermission:'+id+'"]');rp.value='';rp.dispatchEvent(new Event('change',{bubbles:true}));const rs=document.querySelector('[name="roleOverrideSubagents:'+id+'"]');rs.value='';rs.dispatchEvent(new Event('change',{bubbles:true}))}for(const name of ['显示全局统计','完成后立即移入历史','取消后立即移入历史','自动归档空闲审查会话','新会话默认启用子代理']){const label=[...document.querySelectorAll('.ty-settings label')].find(el=>el.textContent.includes(name));if(!label.querySelector('input').checked)label.querySelector('input').click()}})()`)
   await click('保存设置')
   await wait(`document.querySelector('.ty-settings [role=status]')?.innerText.includes('设置已保存')`)
   await click('返回协作')
   await evaluate(`fixture.mount()`)
   await wait(`document.querySelector('.ty-layout')?.dataset.view==='relationships'&&document.querySelectorAll('.ty-task').length===4`)
   await click('逐任务')
   await evaluate(`document.querySelectorAll('.ty-areas button')[1].click()`)
   await wait(`document.querySelectorAll('.ty-task').length===3`)
   await check('retention only limits the default history display and explains that reports are never deleted',`!document.querySelector('[data-task-id="product-older"]')&&fixture.tasks.some(row=>row.id==='product-older')&&document.querySelector('.ty-history-note').innerText.includes('不会删除会话上下文或报告')`)
   await fillProduct('.ty-search','九十天前的报告检索词')
   await wait(`document.querySelectorAll('.ty-task').length===1`)
   await check('search includes history older than the saved default retention range',`!!document.querySelector('[data-task-id="product-older"]')`)
   await fillProduct('.ty-search','')
   await wait(`document.querySelectorAll('.ty-task').length===3`)
   await click('查看更早')
   await wait(`document.querySelectorAll('.ty-task').length===4`)
   await check('view older restores all history locally without deleting context or reports',`!!document.querySelector('[data-task-id="product-older"]')&&fixture.tasks.length===11`)
   await capture('product-history-older-1440.png')
   await evaluate(`document.querySelectorAll('.ty-areas button')[0].click();fixture.updateTask('product-queued',{status:'completed',notificationStatus:'consumed',completedAt:new Date().toISOString()})`)
   await click('刷新')
   await wait(`document.querySelectorAll('.ty-task').length===6`)
   await check('new completion immediately moves to history while pending notifications remain current',`!document.querySelector('[data-task-id="product-queued"]')&&['product-pending','product-unknown','product-notify-failed'].every(id=>document.querySelector('[data-task-id="'+id+'"]'))`)
   await evaluate(`fixture.updateTask('product-active',{status:'cancelled',cancelledAt:new Date().toISOString()})`)
   await click('刷新')
   await wait(`document.querySelectorAll('.ty-task').length===5`)
   await check('new cancellation immediately moves to history',`!document.querySelector('[data-task-id="product-active"]')&&document.querySelector('[data-stat="running"] dd').innerText==='0'`)
   await click('按协作关系')
   await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
   await evaluate(`fixture.mount('conversation.view','sample-unassigned-source')`)
   await wait(`document.querySelectorAll('.ty-task').length===3`)
   await check('390px relationship cards stats archive entries and perspective controls fit without overflow',`document.documentElement.scrollWidth===390&&[...document.querySelectorAll('.ty-viewbar button')].every(el=>el.getBoundingClientRect().height>=44)&&document.querySelectorAll('.ty-stats>div').length===4`)
   await capture('product-relationships-390.png')
   await click('当前会话')
   await wait(`!!document.querySelector('.ty-layout[data-empty-filter="true"]')`)
   await check('390px new relationship view keeps current-empty scope controls and return-all action available',`getComputedStyle(document.querySelector('.ty-rail')).display!=='none'&&getComputedStyle(document.querySelector('.ty-main')).display==='block'&&document.querySelector('.ty-main').innerText.includes('返回所有会话')`)
   await capture('product-current-empty-390.png')
   await click('所有会话')
   await wait(`document.querySelectorAll('.ty-task').length===3`)
   await check('clearing empty current scope restores all global relationship cards',`document.querySelectorAll('.ty-relationship').length===3`)
   for(const theme of ['宣纸青墨','烟青磨砂']){
    await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
    await wait(`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('${theme}')`)
    await check('390px '+theme+' new controls remain opaque and avoid overflow',`document.documentElement.scrollWidth===390&&getComputedStyle(document.querySelector('.ty-root')).backgroundColor!=='rgba(0, 0, 0, 0)'`)
   }
   await capture('product-mist-390.png')
   await click('设置')
   await wait(`!!document.querySelector('[name="historyRetentionDays"]')`)
   await check('390px all new settings fit without horizontal overflow and inputs retain touch targets',`document.documentElement.scrollWidth===390&&[...document.querySelectorAll('.ty-settings input:not([type=checkbox]),.ty-settings select,.ty-settings button')].every(el=>el.getBoundingClientRect().height>=44)`)
   await check('390px route picker and workspace policy cards use the stacked layout',`getComputedStyle(document.querySelector('.ty-route-pool-picker')).gridTemplateColumns.split(' ').length===1&&getComputedStyle(document.querySelector('.ty-workspace-policy-card')).gridTemplateColumns.split(' ').length===1&&getComputedStyle(document.querySelector('.ty-route-pool-item')).flexDirection==='column'&&document.querySelectorAll('[data-route-pool-item]').length===2`)
   await check('390px settings summary cards stack and the save bar stays sticky', `getComputedStyle(document.querySelector('.ty-settings-summary')).gridTemplateColumns.split(' ').length===1&&getComputedStyle(document.querySelector('.ty-savebar')).position==='sticky'`)
   for(const theme of ['墨蓝书房','宣纸青墨','烟青磨砂']){
     await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
     await wait(`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('${theme}')`)
     await check('390px '+theme+' settings group titles, summary cards and sticky save bar keep readable contrast', `(()=>{const lum=c=>{const a=c.slice(c.indexOf('(')+1,-1).split(',').slice(0,3).map(Number).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*a[0]+.7152*a[1]+.0722*a[2]};const bg=el=>{while(el){const c=getComputedStyle(el).backgroundColor;const n=c.slice(c.indexOf('(')+1,-1).split(',').map(Number);if(n.length>=3&&(n.length<4||n[3]>0))return c;el=el.parentElement}return 'rgb(0, 0, 0)'};const ratio=(a,b)=>{const x=lum(a),y=lum(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)};const save=document.querySelector('.ty-savebar');return ['.ty-settings-group-title','.ty-summary-card strong','.ty-summary-line','.ty-savebar-hint'].every(s=>{const es=[...document.querySelectorAll(s)];return es.length>0&&es.every(e=>ratio(getComputedStyle(e).color,bg(e))>=4.5)})&&getComputedStyle(save).backgroundColor===getComputedStyle(document.querySelector('.ty-root')).backgroundColor&&document.documentElement.scrollWidth===390})()`)
   }
   await evaluate(`document.querySelector('[data-jump="history-runtime"]').focus()`)
   await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9})
   await cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9})
   await pause(25)
   await check('keyboard focus-visible ring on the group toggle uses the shared 2px outline', `(()=>{const t=document.querySelector('[data-group-toggle="session-runtime"]');const s=getComputedStyle(t);return document.activeElement===t&&s.outlineStyle==='solid'&&s.outlineWidth==='2px'})()`)
   await capture('product-settings-390.png')


   await check('settings RPC never bypasses requester validation by writing pinnedCollaborations',`fixture.calls.filter(c=>c.endpoint==='settings/update').every(c=>!Object.hasOwn(c.payload.patch,'pinnedCollaborations'))`)
   await check('settings page no longer exposes fixed relationship unpin controls',`!document.querySelector('.ty-pins')&&fixture.settings.pinnedCollaborations.length===1`)
   await click('返回协作')
   await evaluate(`fixture.mount('conversation.view','sample-other-session')`)
   await wait(`!!document.querySelector('.ty-layout')&&document.querySelector('.ty-subtitle').innerText.includes('当前观察 · sample-other-session')`)
   await evaluate(`document.querySelectorAll('.ty-areas button')[2].click()`)
   await wait(`document.querySelector('.ty-layout')?.dataset.area==='pinned'&&document.querySelectorAll('.ty-task').length===1`)
   await evaluate(`document.querySelector('.ty-task').click()`)
   await wait(`!!document.querySelector('.ty-inspector')&&[...document.querySelectorAll('.ty-inspector button')].some(b=>b.textContent.trim()==='取消固定')`)
   await evaluate(`fixture.control.errors['relationship/action']='产品样本：取消固定失败';[...document.querySelectorAll('.ty-inspector button')].find(b=>b.textContent.trim()==='取消固定').click()`)
   await wait(`document.querySelector('.ty-notice [role=alert]')?.innerText.includes('取消固定失败')||document.querySelector('.ty-notice')?.innerText.includes('取消固定失败')`)
   await check('direct unpin failure keeps the acknowledged relationship and offers a retry control',`fixture.settings.pinnedCollaborations.length===1&&[...document.querySelectorAll('.ty-inspector button')].some(b=>b.textContent.trim()==='取消固定')`)
   await evaluate(`delete fixture.control.errors['relationship/action'];[...document.querySelectorAll('.ty-inspector button')].find(b=>b.textContent.trim()==='取消固定').click()`)
   await wait(`fixture.settings.pinnedCollaborations.length===0&&document.querySelector('.ty-layout')?.dataset.area==='pinned'&&document.querySelectorAll('.ty-task').length===0`)
   await check('direct unpin from an observing session saves through the relationship action receipt',`(()=>{const call=fixture.calls.filter(c=>c.endpoint==='relationship/action').at(-1);return call.payload.action==='unpin'&&call.payload.sourceSessionId==='sample-other-session'})()`)
   await check('reopened fixed entry reflects the persisted removal and remains recoverable when empty',`fixture.settings.pinnedCollaborations.length===0&&document.querySelector('.ty-main').innerText.includes('这里还没有固定协作')&&document.querySelector('.ty-main').innerText.includes('返回所有会话')&&document.documentElement.scrollWidth===390`)
   await capture('product-pins-cleared-390.png')
   await evaluate(`document.querySelectorAll('.ty-areas button')[1].click()`)
   await click('逐任务')
   await wait(`!!document.querySelector('[data-task-id="product-done"]')`)
   await evaluate(`document.querySelector('[data-task-id="product-done"]').click()`)
   await check('390px history report keeps literal text visible without horizontal overflow',`document.querySelector('.ty-report').innerText.includes('报告唯一检索 <script>literal report</script>')&&getComputedStyle(document.querySelector('.ty-main')).display!=='none'&&document.documentElement.scrollWidth===390`)
   await check('changing fixed settings does not delete any task context or historical report',`fixture.tasks.length===11&&fixture.tasks.some(row=>row.id==='product-older'&&row.result.summary==='九十天前的报告检索词')`)
   await capture('product-history-report-390.png')

   await check('all settings writes omit the retired maxConcurrent while archive workers keep their own parameter',`fixture.calls.filter(c=>c.endpoint==='settings/update').every(c=>!Object.hasOwn(c.payload.patch,'maxConcurrent')&&Number.isSafeInteger(c.payload.patch.archiveConcurrency))`)

   await evaluate(`fixture.beforeCompletionStats=Number(document.querySelector('[data-stat="completedToday"] dd').innerText);fixture.updateTask('product-older',{completedAt:null,updatedAt:new Date().toISOString(),title:'统计核验：仅更新时间',events:[]})`)
   await click('刷新')
   await wait(`document.querySelector('[data-task-id="product-older"]')?.innerText.includes('仅更新时间')`)
   await check('updatedAt today without a completion field or event does not increase today completion count',`Number(document.querySelector('[data-stat="completedToday"] dd').innerText)===fixture.beforeCompletionStats`)
   await evaluate(`fixture.updateTask('product-older',{title:'统计核验：结果事件',events:[{type:'result',at:new Date().toISOString(),text:'公开结果事件'}]})`)
   await click('刷新')
   await wait(`document.querySelector('[data-task-id="product-older"]')?.innerText.includes('结果事件')`)
   await check('result event today counts when no explicit completedAt is recorded',`Number(document.querySelector('[data-stat="completedToday"] dd').innerText)===fixture.beforeCompletionStats+1`)
   await evaluate(`fixture.control.statsOverride={total:fixture.tasks.length,completed:fixture.tasks.filter(row=>row.status==='completed').length,completedToday:0};fixture.control.holdOffset=10`)
   await click('刷新')
   await wait(`fixture.control.pending.length>0`)
   await check('partial pagination never publishes the first-page global statistics before all pages load',`Number(document.querySelector('[data-stat="completedToday"] dd').innerText)===fixture.beforeCompletionStats+1`)
   await evaluate(`fixture.control.holdOffset=null;fixture.release()`)
   await wait(`document.querySelector('[data-stat="completedToday"] dd').innerText==='0'`)
   await check('complete matching snapshot statistics remain global in the history task filter',`document.querySelector('.ty-layout').dataset.area==='history'&&fixture.control.statsOverride.total===fixture.tasks.length&&document.querySelector('[data-stat="completedToday"] dd').innerText==='0'`)
   await evaluate(`fixture.control.statsOverride.total++;fixture.updateTask('product-done',{title:'统计核验：完整性不匹配'})`)
   await click('刷新')
   await wait(`document.querySelector('.ty-detail-title')?.innerText.includes('完整性不匹配')`)
   await check('snapshot total mismatch rejects a partial or stale authoritative completion count',`Number(document.querySelector('[data-stat="completedToday"] dd').innerText)===fixture.beforeCompletionStats+1`)
   await evaluate(`fixture.control.statsOverride=null;const row=fixture.tasks.find(row=>row.id==='product-done');fixture.updateTask('product-done',{result:{...row.result,changedFiles:['report-file-unique'],checks:[{command:'report-command-unique',status:'report-status-unique',output:'report-output-unique'}]},events:[{type:'review',at:new Date().toISOString(),text:'public-timeline-unique'},{type:'thinking',text:'hidden-reasoning-unique'}]})`)
   await click('刷新')
   await wait(`document.querySelector('.ty-report')?.innerText.includes('report-command-unique')`)
   for(const token of ['report-file-unique','report-command-unique','report-status-unique','report-output-unique','public-timeline-unique']){
    await fillProduct('.ty-search',token)
    await wait(`document.querySelectorAll('.ty-task').length===1&&!!document.querySelector('[data-task-id="product-done"]')`)
    await check('public report search finds '+token,`document.querySelectorAll('.ty-task').length===1&&!!document.querySelector('[data-task-id="product-done"]')`)
   }
   await fillProduct('.ty-search','hidden-reasoning-unique')
   await wait(`document.querySelectorAll('.ty-task').length===0`)
   await check('report search excludes reasoning events from its public index',`document.querySelectorAll('.ty-task').length===0`)
   await fillProduct('.ty-search','')
   await wait(`document.querySelectorAll('.ty-task').length>0`)

   await click('发起协作')
   await wait(`!!document.querySelector('#ty-collab-task')`)
   await check('new collaboration dialog opens separately from legacy review',`!document.querySelector('#ty-source-session')&&document.querySelector('#ty-collab-role').value==='review'&&document.querySelector('#ty-collab-access').value==='read'`)
   await evaluate(`(()=>{const s=document.querySelector('#ty-collab-role');s.value='develop';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await wait(`document.querySelector('#ty-collab-access').value==='write'`)
   await fillProduct('#ty-collab-task','样本新协作任务')
   await fillProduct('#ty-collab-acceptance','样本新协作验收')
   await fillProduct('#ty-collab-repo','D:\\\\sample\\\\repo')
   await fillProduct('#ty-collab-scopes','src')
   await click('核对发起协作')
   await wait(`document.querySelector('[role=dialog]')?.innerText.includes('确认发起协作')`)
   await check('collaboration first submit only confirms',`!fixture.calls.some(c=>c.endpoint==='collab/spawn')`)
   await evaluate(`fixture.control.collabHold=true`)
   await click('确认创建协作会话')
   await wait(`fixture.control.collabPending.length>0`)
   await wait(`document.querySelector('[role=dialog]')?.innerText.includes('正在核查')`)
   await check('busy collaboration dialog keeps focus inside',`document.querySelector('[role=dialog]')?.contains(document.activeElement)===true`)
   await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9})
   await cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9})
   await pause(25)
   await check('Tab in busy collaboration dialog stays inside',`document.querySelector('[role=dialog]')?.contains(document.activeElement)===true`)
   await evaluate(`fixture.control.collabHold=false;fixture.control.collabPending.splice(0).forEach(fn=>fn())`)
   await wait(`!document.querySelector('[role=dialog]')`)
   await check('collaboration spawn payload omits local origin and creates a task',`(()=>{const call=fixture.calls.filter(c=>c.endpoint==='collab/spawn').at(-1);return !!call&&call.payload.collabRoleId==='develop'&&call.payload.accessMode==='write'&&!Object.hasOwn(call.payload,'origin')&&fixture.tasks.some(row=>row.origin==='spawn'&&row.collabRoleId==='develop')})()`)

   await check('conversation view shows runtime status chips and a prominent settings entry without a separate role manager shortcut', `(()=>{const bar=document.querySelector('.ty-statusbar'),btn=document.querySelector('[data-open-settings="true"]');return !!bar&&bar.innerText.includes('权限 ')&&bar.innerText.includes('子代理 ')&&bar.innerText.includes('角色覆盖 ')&&btn?.textContent.trim()==='设置'&&btn.classList.contains('ty-button-primary')&&![...document.querySelectorAll('.ty-toolbar button')].some(b=>b.textContent.trim()==='角色管理')})()`)
   await click('设置')
   await wait(`!!document.querySelector('.ty-settings')`)
   await click('打开角色管理（任务默认授权与模型路由）')
   await wait(`!!document.querySelector('#ty-collab-roles-title')`)
   await capture('product-roles-390.png')
   await check('role manager lists builtin roles',`document.querySelector('[role=dialog]').innerText.includes('审查（review）')&&document.querySelector('[role=dialog]').innerText.includes('内置')`)
   await check('built-in role model route is a visible text button with icon inside its role card', `(()=>{const b=document.querySelector('[data-role-model="review"]'),card=b?.closest('.ty-role-card'),r=b?.getBoundingClientRect();return !!card&&b.classList.contains('ty-button-link')&&!!b.querySelector('svg')&&b.textContent.trim()==='模型路由'&&r.width>0&&r.height>=44&&getComputedStyle(b).borderTopColor==='rgba(0, 0, 0, 0)'})()`)
   await check('role model route text keeps readable contrast on the role card', `(()=>{const b=document.querySelector('[data-role-model="review"]'),c=b.closest('.ty-role-card');const lum=c=>{const a=c.slice(c.indexOf('(')+1,-1).split(',').slice(0,3).map(Number).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*a[0]+.7152*a[1]+.0722*a[2]};const x=lum(getComputedStyle(b).color),y=lum(getComputedStyle(c).backgroundColor);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)>=4.5})()`)
   await check('role manager exposes read/write defaults for built-in roles',`document.querySelector('[data-role-default="review"]')?.value==='read'&&document.querySelector('[data-role-default="develop"]')?.value==='write'`)
   await evaluate(`(()=>{const s=document.querySelector('[data-role-default="review"]');s.value='write';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await wait(`document.querySelector('[data-role-default="review"]')?.value==='write'`)
   await check('role manager default access edit stays in settings draft until save', `fixture.settings.roleDefaultAccessModes?.review!=='write'&&!fixture.calls.some(c=>c.endpoint==='settings/update'&&c.payload.patch.roleDefaultAccessModes?.review==='write')&&!!document.querySelector('[data-unsaved]')`)
   await evaluate(`document.querySelector('[data-role-model="review"]').click()`)
   await wait(`!!document.querySelector('#ty-builtin-route-provider')`)
  await check('clicking model route opens the route editor immediately beneath its own role card', `(()=>{const btn=document.querySelector('[data-role-model="review"]');const card=btn?.closest('.ty-role-card');const form=document.querySelector('.ty-role-route-editor');return !!card&&!!form&&form.querySelector('#ty-builtin-route-provider')&&card.parentElement===form.parentElement&&(form.compareDocumentPosition(card)&Node.DOCUMENT_POSITION_PRECEDING)!==0&&form.previousElementSibling===card&&document.querySelectorAll('.ty-role-card').length>=5})()`)
   await evaluate(`(()=>{const s=document.querySelector('#ty-builtin-route-provider');s.value='sample-local';s.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await pause(25)
   await evaluate(`(()=>{const s=document.querySelector('#ty-builtin-route-model');s.value='sample-review';s.dispatchEvent(new Event('change',{bubbles:true}));const e=document.querySelector('#ty-builtin-route-effort');e.value='xhigh';e.dispatchEvent(new Event('change',{bubbles:true}))})()`)
   await click('保存模型路由')
   await wait(`document.querySelector('[role=dialog]').innerText.includes('路由 sample-local/sample-review')`)
   await check('role manager model route edit stays in settings draft until save', `fixture.settings.roleModelRoutes?.review?.provider!=='sample-local'&&!fixture.calls.some(c=>c.endpoint==='settings/update'&&c.payload.patch.roleModelRoutes?.review?.provider==='sample-local')`)
   await fillProduct('#ty-role-id','custom.architect')
   await fillProduct('#ty-role-label','架构')
   await fillProduct('#ty-role-scopes','docs')
   await fillProduct('#ty-role-model-provider','openminds-me')
   await fillProduct('#ty-role-model-model','gpt-6.3-astra')
   await fillProduct('#ty-role-model-effort','xhigh')
   await click('保存自定义角色')
   await wait(`document.querySelector('[role=dialog]').innerText.includes('custom.architect')&&document.querySelector('[role=dialog]').innerText.includes('自定义')`)
   await check('role manager saves a custom role with model route',`fixture.calls.some(c=>c.endpoint==='collab/roles/save'&&c.payload.role.id==='custom.architect'&&c.payload.role.modelRoute.provider==='openminds-me'&&c.payload.role.modelRoute.reasoningEffort==='xhigh')&&document.querySelector('[role=dialog]').innerText.includes('路由 openminds-me/gpt-6.3-astra')`)
   await evaluate(`(()=>{const b=[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent.trim()==='编辑');if(!b)throw Error('dialog edit absent');b.click()})()`)
   await wait(`document.querySelector('#ty-role-id')?.disabled===true&&document.querySelector('#ty-role-id')?.value==='custom.architect'`)
   await click('取消编辑')
   await wait(`document.querySelector('#ty-role-id')?.disabled===false`)
   await click('软删除')
   await wait(`!document.querySelector('[role=dialog]').innerText.includes('custom.architect')`)
   await check('role manager soft deletes through the role RPC',`fixture.calls.some(c=>c.endpoint==='collab/roles/delete'&&c.payload.id==='custom.architect')`)
   await click('关闭')
   await wait(`!document.querySelector('[role=dialog]')`)
   await evaluate(`fixture.control.errors['collab/roles/list']='样本：角色列表读取失败'`)
   await click('打开角色管理（任务默认授权与模型路由）')
   await wait(`document.querySelector('[role=dialog]')?.innerText.includes('角色列表读取失败')`)
   await check('role list failure is visible with retry',`document.querySelector('[role=dialog]').innerText.includes('重试读取角色')`)
   await evaluate(`delete fixture.control.errors['collab/roles/list']`)
   await click('重试读取角色')
   await wait(`!document.querySelector('[role=dialog]')?.innerText.includes('角色列表读取失败')&&document.querySelector('[role=dialog]').innerText.includes('审查（review）')`)
   await click('关闭')
   await wait(`!document.querySelector('[role=dialog]')`)
   await click('保存设置')
   await wait(`fixture.settings.roleDefaultAccessModes?.review==='write'&&fixture.settings.roleModelRoutes?.review?.provider==='sample-local'`)
   await check('settings save submits role manager draft changes in one update', `(()=>{const calls=fixture.calls.filter(c=>c.endpoint==='settings/update'&&c.payload.patch.roleDefaultAccessModes?.review==='write'&&c.payload.patch.roleModelRoutes?.review?.provider==='sample-local');return calls.length===1&&calls[0].payload.patch.roleModelRoutes.review.model==='sample-review'&&calls[0].payload.patch.roleModelRoutes.review.reasoningEffort==='xhigh'})()`)

   // 1.8.0: WorkflowGraph + Peer Chat MVP（离线样本 RPC）
   await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
   await evaluate(`localStorage.setItem('session-collab-theme','night');fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-workflow')`)
   await check('workflow graph renders at TaskDetail top and Inspector top with at most 11 nodes',`(()=>{const graphs=[...document.querySelectorAll('.ty-workflow')];return graphs.length>=2&&graphs.every(g=>g.dataset.compact==='true'?!!g.querySelector('.ty-workflow-mainflow'):Number(g.querySelector('.ty-workflow-canvas').dataset.nodes)<=11)&&graphs.some(g=>g.dataset.compact==='false')&&graphs.some(g=>g.dataset.compact==='true')})()`)
   await check('workflow graph shows autonomyBudget chip from snapshot',`[...document.querySelectorAll('.ty-workflow')].every(g=>g.innerText.includes('自主协作预算 1/4'))`)
   await check('workflow phase chip maps only dispatched/dispatching phases without stop request',`(()=>{const w=window.__UI_PLUGIN__.__test;return w.workflowPhaseChip({status:'dispatched',phase:'review'})==='正在审查'&&w.workflowPhaseChip({status:'dispatching',phase:'modification'})==='正在修改'&&w.workflowPhaseChip({status:'dispatched',phase:'check'})==='检查中'&&w.workflowPhaseChip({status:'dispatched',phase:'blocked'})==='遇到阻碍'&&w.workflowPhaseChip({status:'completed',phase:'review'})===null&&w.workflowPhaseChip({status:'dispatched',phase:'review',stopRequestedAt:'2026-12-14T08:00:00+08:00'})===null})()`)
   await check('workflow notification chip never says handled and shows explicit stop request',`(()=>{const w=window.__UI_PLUGIN__.__test;return ['pending','sending','sent','consumed','unknown','failed'].every(s=>{const c=w.workflowNotificationChip({notificationStatus:s});return typeof c==='string'&&!c.includes('已处理')})&&w.workflowNotificationChip({notificationStatus:'sent',stopRequestedAt:'x'})==='已请求停止'})()`)
   await check('workflow graph never writes back task.status',`(()=>{const w=window.__UI_PLUGIN__.__test;const t={id:'x',status:'reviewing',phase:'review',requesterId:'sample-author',targetSessionId:'sample-reviewer',updatedAt:'2026-12-14T07:55:00+08:00',createdAt:'2026-12-14T07:40:00+08:00',task:'x'};w.buildWorkflowGraph({tasks:[t],sessions:[]});return t.status==='reviewing'})()`)
   await check('workflow graph marks the current task once in both TaskDetail and Inspector graphs',`(()=>{const graphs=[...document.querySelectorAll('.ty-workflow')];return graphs.length>=2&&graphs.every(g=>{if(g.dataset.compact==='true'){const stages=[...g.querySelectorAll('.ty-workflow-stage')];return stages.length===4&&stages[1].getAttribute('aria-pressed')==='true'&&g.innerText.includes('当前：')}const focused=[...g.querySelectorAll('.ty-workflow-node[data-focus="true"]')];return focused.length===1&&focused[0].getAttribute('aria-pressed')==='true'&&g.innerText.includes('当前：')})})()`)
   await check('workflow graph keeps the focused group beyond the recent 8 with node and group caps',`(()=>{const w=window.__UI_PLUGIN__.__test;const tasks=[];for(let i=0;i<9;i++)tasks.push({id:'focus-g'+i,requesterId:'r'+i,targetSessionId:'t'+i,status:'completed',task:'x',createdAt:'2026-12-14T07:00:00+08:00',updatedAt:'2026-12-14T07:'+String(30-i).padStart(2,'0')+':00+08:00'});const g=w.buildWorkflowGraph({tasks,sessions:[],focusTaskId:'focus-g8'});return g.nodes.length<=11&&g.groupCount<=8&&g.nodes.some(n=>n.id==='focus-g8'&&n.focus===true)&&g.focusGroupKey===JSON.stringify(['r8','t8'])})()`)

   await click('对话')
   await wait(`!!document.querySelector('.ty-chat')`)
   await check('chat pane is an independent .ty-chat container, not .ty-layout[data-selected]',`!!document.querySelector('.ty-chat')&&!document.querySelector('.ty-layout[data-selected]')&&!document.querySelector('.ty-chat [data-selected]')`)
   await check('chat threads come from snapshot.chats without peer_chat_targets or peer_chat_threads RPC',`fixture.calls.every(c=>!['peer_chat_targets','peer_chat_threads'].includes(c.endpoint))&&document.querySelectorAll('.ty-chat-thread').length===2&&document.querySelector('.ty-chat').innerText.includes('未读 2 条')`)
   await check('opening the chat pane reads no thread until a thread is opened',`!fixture.calls.some(c=>c.endpoint==='peer_chat_read')`)
   await evaluate(`document.querySelector('[data-thread-id="thread-sample-1"]').click()`)
   await wait(`!!document.querySelector('.ty-chat-log')&&document.querySelector('.ty-chat-log').innerText.includes('样本：对等对话消息一')`)
   await check('opening a thread calls peer_chat_read once and renders role=log aria-live=polite',`fixture.calls.filter(c=>c.endpoint==='peer_chat_read').length===1&&fixture.calls.find(c=>c.endpoint==='peer_chat_read').payload.threadId==='thread-sample-1'&&document.querySelector('.ty-chat-log').getAttribute('role')==='log'&&document.querySelector('.ty-chat-log').getAttribute('aria-live')==='polite'`)
   await check('chat thread buttons and composer are keyboard-focusable controls',`document.querySelector('[data-thread-id="thread-sample-1"]').tagName==='BUTTON'&&document.querySelector('.ty-chat-input').tagName==='TEXTAREA'`)
   await evaluate(`(()=>{const el=document.querySelector('.ty-chat-input');const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;set.call(el,'样本：键盘发送的一条对等消息');el.dispatchEvent(new Event('input',{bubbles:true}))})()`)
   await wait(`document.querySelector('.ty-chat-input').value==='样本：键盘发送的一条对等消息'`)
   await evaluate(`document.querySelector('.ty-chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`)
   await pause(80)
   await check('bare Enter in the chat textarea does not send or get hijacked',`!fixture.calls.some(c=>c.endpoint==='peer_chat_send')&&document.querySelector('.ty-chat-input').value==='样本：键盘发送的一条对等消息'`)
   await evaluate(`document.querySelector('.ty-chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}))`)
   await wait(`fixture.calls.some(c=>c.endpoint==='peer_chat_send')&&document.querySelector('.ty-chat-log').innerText.includes('样本：键盘发送的一条对等消息')`)
   await check('Ctrl+Enter sends through peer_chat_send with actor sessionId and reloads the thread',`(()=>{const c=fixture.calls.find(c=>c.endpoint==='peer_chat_send');return c.payload.sessionId==='sample-author'&&c.payload.to==='sample-reviewer'&&c.payload.text==='样本：键盘发送的一条对等消息'&&c.payload.threadId==='thread-sample-1'})()`)
   await capture('peer-chat-1440.png')
   await click('删除线程')
   await wait(`document.querySelector('.ty-chat').innerText.includes('确认删除这个线程')`)
   await check('delete thread asks for confirmation before any delete RPC',`!fixture.calls.some(c=>c.endpoint==='peer_chat_thread_delete')`)
   await click('确认删除')
   await wait(`fixture.calls.some(c=>c.endpoint==='peer_chat_thread_delete')&&!document.querySelector('[data-thread-id="thread-sample-1"]')`)
   await check('confirmed delete calls peer_chat_thread_delete with confirm true and actor sessionId',`(()=>{const c=fixture.calls.find(c=>c.endpoint==='peer_chat_thread_delete');return c.payload.confirm===true&&c.payload.sessionId==='sample-author'&&c.payload.threadId==='thread-sample-1'})()`)
   await evaluate(`fixture.control.errors['peer_chat_read']='样本：线程读取失败'`)
   await evaluate(`document.querySelector('[data-thread-id="thread-sample-2"]').click()`)
   await wait(`document.querySelector('.ty-chat-error')?.innerText.includes('线程读取失败')`)
   await check('thread read failure is shown as an alert without rendering another thread',`document.querySelector('.ty-chat-error')?.getAttribute('role')==='alert'&&document.querySelector('.ty-chat').innerText.includes('线程读取失败')&&!document.querySelector('.ty-chat-log')?.innerText.includes('样本：另一个线程的消息')`)
   await evaluate(`delete fixture.control.errors['peer_chat_read']`)
   await evaluate(`document.querySelector('[data-thread-id="thread-sample-2"]').click()`)
   await wait(`document.querySelector('.ty-chat-log')?.innerText.includes('样本：另一个线程的消息')`)
   await check('reopening the thread after the read failure recovers and shows its messages',`document.querySelector('.ty-chat-error')===null&&document.querySelector('.ty-chat-log').innerText.includes('样本：另一个线程的消息')`)
   for(const [name,label] of [['宣纸青墨','paper'],['烟青磨砂','mist'],['墨蓝书房','night']]){
    await evaluate(`document.querySelector('[aria-label="切换同砚主题"]').click()`)
    await wait(`document.querySelector('[aria-label="切换同砚主题"]').innerText.includes('${name}')`)
    await check('1440px '+name+' chat panel stays opaque under three themes',`getComputedStyle(document.querySelector('.ty-root')).backgroundColor!=='rgba(0, 0, 0, 0)'&&getComputedStyle(document.querySelector('.ty-chat')).backgroundColor!=='rgba(0, 0, 0, 0)'`)
   }
   await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
   await evaluate(`fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-panes')`)
   await click('对话')
   await wait(`!!document.querySelector('.ty-chat')`)
   await evaluate(`document.querySelector('[data-thread-id="thread-sample-2"]').click()`)
   await wait(`!!document.querySelector('.ty-chat-input')`)
   await check('390px chat pane has its own responsive rules with no horizontal overflow',`document.documentElement.scrollWidth===390&&document.querySelector('.ty-chat').getBoundingClientRect().width<=390&&document.querySelector('.ty-chat-input').getBoundingClientRect().width<=390&&getComputedStyle(document.querySelector('.ty-chat-body')).gridTemplateColumns.split(' ').length===1`)
   await check('390px chat controls retain 44px touch targets',`[...document.querySelectorAll('.ty-chat button')].every(b=>b.getBoundingClientRect().height>=44)`)
   await capture('peer-chat-390.png')
   await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]})
   await wait(`matchMedia('(prefers-reduced-motion: reduce)').matches`)
   await check('prefers-reduced-motion disables chat and workflow animation and transition',`getComputedStyle(document.querySelector('.ty-chat')).transitionDuration==='0s'&&getComputedStyle(document.querySelector('.ty-chat')).animationName==='none'`)
   await cdp('Emulation.setEmulatedMedia',{features:[]})
   await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
   await evaluate(`fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')`)

   // ===== 1.8.3：状态条 / 工作流图 SVG / 增量 opt-in / 50 条分页 / visibilitychange / 三主题 / 390px / reduced-motion =====
   await evaluate(`localStorage.setItem('session-collab-theme','night');fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-statusbar')&&!!document.querySelector('.ty-workflow')`)
   await check('1.8.3 status bar keeps runtime chips and one prominent settings entry without duplicate theme or role-manager buttons', `(()=>{const bar=document.querySelector('.ty-statusbar'),top=document.querySelector('.ty-top');return ['权限 ','子代理 ','角色覆盖 ','热情度 '].every(t=>bar.innerText.includes(t))&&[...top.querySelectorAll('button')].filter(b=>b.textContent.trim()==='设置').length===1&&document.querySelector('[data-open-settings="true"]').classList.contains('ty-button-primary')&&document.querySelectorAll('[aria-label="切换同砚主题"]').length===1&&!top.innerText.includes('角色管理')})()`)
   await check('1.8.3 unread status chip only appears from real snapshot.chats unread data', `(()=>{const chip=document.querySelector('[data-unread-chip="true"]');return !chip||(chip.textContent==='未读 1'&&document.querySelector('.ty-statusbar').contains(chip))})()`)
   await check('1.8.3 workflow graph draws SVG edges with arrow markers between non-overlapping node buttons', `(()=>{const graphs=[...document.querySelectorAll('.ty-workflow')].filter(g=>g.dataset.compact==='false');return graphs.length>=1&&graphs.every(g=>{const svg=g.querySelector('svg.ty-workflow-edges'),canvas=g.querySelector('.ty-workflow-canvas'),nodes=[...g.querySelectorAll('.ty-workflow-node')],paths=svg?[...svg.querySelectorAll('path.ty-workflow-edge')]:[],marker=svg?svg.querySelector('marker path.ty-workflow-arrow'):null;if(!svg||!marker||paths.length===0||paths.length!==Number(canvas.dataset.edges))return false;if(!paths.every(p=>/^M [0-9.]+ [0-9.]+ C /.test(p.getAttribute('d'))&&/^url\\(#ty-wf-arrow-/.test(p.getAttribute('marker-end')||'')))return false;const boxes=nodes.map(n=>n.getBoundingClientRect());const overlap=boxes.some((a,i)=>boxes.some((b,j)=>i<j&&a.left<b.right-1&&b.left<a.right-1&&a.top<b.bottom-1&&b.top<a.bottom-1));return !overlap&&nodes.every(n=>n.tagName==='BUTTON')&&nodes.some(n=>n.getAttribute('aria-pressed')==='true')&&nodes.every(n=>Number.isFinite(n.getBoundingClientRect().width)&&n.getBoundingClientRect().width>0)})})()`)
   await check('1.8.3 workflow nodes carry status colors, focus highlight and recent-event or notification chips', `(()=>{const g=document.querySelector('.ty-workflow[data-compact="false"]');const focused=g.querySelector('.ty-workflow-node[data-focus="true"]');const other=g.querySelector('.ty-workflow-node:not([data-focus="true"])');const edge=g.querySelector('.ty-workflow-edge');return !!focused&&focused.getAttribute('aria-pressed')==='true'&&getComputedStyle(focused).borderColor!==getComputedStyle(other).borderColor&&getComputedStyle(edge).stroke!=='none'&&getComputedStyle(g.querySelector('.ty-workflow-arrow')).fill===getComputedStyle(g.querySelector('.ty-workflow-lane-arrow')).color&&!!g.querySelector('[data-event-chip="true"], [data-notice-chip="true"], [data-phase-chip="true"]')&&g.querySelectorAll('.ty-workflow-lane-label').length>=1})()`)
   await check('1.8.3 workflow lane labels read source to target and the canvas scrolls horizontally', `(()=>{const g=document.querySelector('.ty-workflow[data-compact="false"]');const labels=[...g.querySelectorAll('.ty-workflow-lane-label')];return labels.length>=1&&labels.every(l=>l.querySelector('.ty-workflow-lane-arrow')?.textContent==='→'&&l.innerText.trim().length>2)&&getComputedStyle(g.querySelector('.ty-workflow-scroll')).overflowX==='auto'})()`)
   await evaluate(`document.querySelector('.ty-workflow-node').focus()`)
   await check('1.8.3 workflow nodes stay keyboard-focusable and focus-visible outline rules exist', `document.activeElement.classList.contains('ty-workflow-node')&&(()=>{for(const sheet of document.styleSheets){try{for(const rule of sheet.cssRules){if(rule.selectorText&&rule.selectorText.includes('.ty-root :focus-visible')&&rule.cssText.includes('outline'))return true}}catch{}}return false})()`)
   await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]})
   await wait(`matchMedia('(prefers-reduced-motion: reduce)').matches`)
   await check('1.8.3 prefers-reduced-motion disables workflow node and edge transitions', `getComputedStyle(document.querySelector('.ty-workflow-node')).transitionDuration==='0s'&&getComputedStyle(document.querySelector('.ty-workflow-edge')).transitionDuration==='0s'`)
   await cdp('Emulation.setEmulatedMedia',{features:[]})
   const flowThemeColors=[]
   for (const [label, id] of [['宣纸青墨','paper'],['烟青磨砂','mist'],['墨蓝书房','night']]) {
     await evaluate(`localStorage.setItem('session-collab-theme','${id}');fixture.mount('conversation.view','sample-author')`)
     await wait(`document.querySelector('.ty-root')?.dataset.theme==='${id}'&&!!document.querySelector('.ty-workflow-arrow')`)
     flowThemeColors.push(await evaluate(`(()=>{const g=document.querySelector('.ty-workflow[data-compact="false"]');return [getComputedStyle(g.querySelector('.ty-workflow-arrow')).fill,getComputedStyle(g.querySelector('.ty-workflow-edge')).stroke,getComputedStyle(g.querySelector('.ty-workflow-node')).backgroundColor,getComputedStyle(document.querySelector('.ty-root')).backgroundColor].join('|')})()`))
   }
   await check('1.8.3 workflow arrows, edges and nodes follow each of the three theme palettes', `new Set(${JSON.stringify(flowThemeColors)}).size===3`)
   await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
   await evaluate(`localStorage.setItem('session-collab-theme','night');fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')`)
   await evaluate(`document.querySelector('.ty-task').click()`)
   await wait(`!!document.querySelector('.ty-workflow')&&document.querySelector('.ty-workflow').getBoundingClientRect().width>0`)
   await check('1.8.3 390px workflow stays inside a horizontal scroll container without page overflow', `(()=>{const w=document.querySelector('.ty-workflow'),scroll=w.querySelector('.ty-workflow-scroll'),canvas=w.querySelector('.ty-workflow-canvas');return document.documentElement.scrollWidth===390&&scroll.getBoundingClientRect().width<=w.getBoundingClientRect().width+1&&getComputedStyle(scroll).overflowX==='auto'&&canvas.getBoundingClientRect().width>0&&[...w.querySelectorAll('.ty-workflow-node')].every(n=>n.getBoundingClientRect().width>0)})()`)
   await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
   await evaluate(`fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')`)
   const savedTasks = await evaluate('JSON.stringify(fixture.tasks)')
   // 增量 opt-in：夹具在 control.incremental 非空时才返回 generation/resetCursor 元数据；默认全量路径断言零改。
   await evaluate(`fixture.control.incremental={store:3,settings:1,baseSeq:0,latestSeq:0,mutationRevision:0};fixture.replaceTasks(JSON.parse(${JSON.stringify(savedTasks)}));fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')&&!!document.querySelector('.ty-statusbar')`)
   await evaluate(`fixture.calls.length=0;document.querySelector('[aria-label="刷新协作关系"]').click()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='snapshot'&&c.payload.afterSeq!==undefined)`)
   await check('1.8.3 refresh after a full snapshot sends the opt-in incremental tuple instead of offset pagination', `(()=>{const c=fixture.calls.filter(c=>c.endpoint==='snapshot').at(-1);return c.payload.afterSeq===0&&c.payload.baseSeq===0&&c.payload.mutationRevision===0&&c.payload.generation.store===3&&c.payload.generation.settings===1&&c.payload.offset===undefined&&c.payload.sessionId==='sample-author'})()`)
   await click('逐任务')
   await wait(`document.querySelector('.ty-layout')?.dataset.view==='tasks'`)
   await evaluate(`fixture.updateTask('product-waiting',{title:'产品样本 · 增量更新标题'});fixture.calls.length=0;document.querySelector('[aria-label="刷新协作关系"]').click()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='snapshot')&&[...document.querySelectorAll('.ty-task')].some(el=>el.innerText.includes('增量更新标题'))`)
   await check('1.8.3 incremental response merges the changed task and advances afterSeq/mutationRevision', `(()=>{const calls=fixture.calls.filter(c=>c.endpoint==='snapshot');return calls.length===1&&calls[0].payload.afterSeq===0&&calls[0].payload.mutationRevision===0&&[...document.querySelectorAll('.ty-task')].some(el=>el.innerText.includes('增量更新标题'))&&document.querySelectorAll('.ty-task').length>0})()`)
   await evaluate(`fixture.calls.length=0;document.querySelector('[aria-label="刷新协作关系"]').click()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='snapshot')`)
   await check('1.8.3 steady-state polling advances the client baseline and stays incremental', `(()=>{const c=fixture.calls.filter(c=>c.endpoint==='snapshot').at(-1);return c.payload.afterSeq===1&&c.payload.mutationRevision===1&&c.payload.generation.store===3&&c.payload.offset===undefined})()`)
   await evaluate(`fixture.removeTask('product-queued');fixture.calls.length=0;document.querySelector('[aria-label="刷新协作关系"]').click()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='snapshot')&&!document.querySelector('[data-task-id="product-queued"]')`)
   await check('1.8.3 a removed task bumps generation.store and the client rebuilds its baseline from a resetCursor full snapshot', `(()=>{const calls=fixture.calls.filter(c=>c.endpoint==='snapshot');return calls.length===1&&calls[0].payload.afterSeq===1&&calls[0].payload.generation.store===3&&calls[0].payload.offset===undefined&&document.querySelectorAll('.ty-task').length>0})()`)
   await evaluate(`fixture.calls.length=0;document.querySelector('[aria-label="刷新协作关系"]').click()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='snapshot')`)
   await check('1.8.3 after a resetCursor full the client resumes incremental with the new store generation', `(()=>{const c=fixture.calls.filter(c=>c.endpoint==='snapshot').at(-1);return c.payload.afterSeq===1&&c.payload.generation.store===4&&c.payload.baseSeq===1})()`)
   // 50 条分页：120 条任务时列表只渲染 50 行，翻页按钮 ≥44px，选中项不随窗口变化清空。
   await evaluate(`fixture.control.incremental=null;const many=[];for(let i=0;i<120;i++){many.push({id:'rail-'+i,title:'分页样本 '+String(i+1).padStart(3,'0'),requesterId:'sample-author',targetSessionId:'sample-reviewer',status:'reviewing',notificationStatus:'none',task:'分页样本',acceptance:'分页验收',repoPath:'D:\\\\\\\\sample',createdAt:new Date(Date.now()-i*1000).toISOString(),updatedAt:new Date(Date.now()-i*1000).toISOString()});}fixture.replaceTasks(many);fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')`)
   await click('逐任务')
   await wait(`document.querySelector('.ty-layout')?.dataset.view==='tasks'&&document.querySelectorAll('.ty-task').length===50&&document.querySelector('.ty-task').dataset.taskId==='rail-1'`)
   await check('1.8.3 task rail windows rows into 50-item pages while data-list-count still reports the full list', `(()=>{const info=document.querySelector('[data-rail-page-info]');return document.querySelectorAll('.ty-task').length===50&&document.querySelector('[data-list-count]').textContent==='120'&&info?.textContent==='第 1 / 3 页'&&document.querySelector('[data-rail-page-prev]').disabled===true&&document.querySelector('[data-rail-page-next]').disabled===false})()`)
   await check('1.8.3 task rail pager buttons keep 44px touch targets', `[...document.querySelectorAll('.ty-rail-pager button')].every(b=>b.getBoundingClientRect().height>=44&&b.getBoundingClientRect().width>=44)`)
   await evaluate(`document.querySelector('[data-rail-page-next]').click()`)
   await wait(`document.querySelector('[data-rail-page-info]')?.textContent==='第 2 / 3 页'`)
   await check('1.8.3 next page shows rows 51-100 with stable task ids', `(()=>{const rows=[...document.querySelectorAll('.ty-task')];return rows.length===50&&rows[0].dataset.taskId==='rail-51'&&rows[49].dataset.taskId==='rail-100'&&!document.querySelector('[data-rail-page-prev]').disabled&&!document.querySelector('[data-rail-page-next]').disabled})()`)
   await evaluate(`document.querySelector('[data-rail-page-next]').click()`)
   await wait(`document.querySelector('[data-rail-page-info]')?.textContent==='第 3 / 3 页'`)
   await check('1.8.3 last page shows the remaining 20 rows and disables next', `(()=>{const rows=[...document.querySelectorAll('.ty-task')];return rows.length===20&&rows[0].dataset.taskId==='rail-101'&&rows[19].dataset.taskId==='rail-0'&&document.querySelector('[data-rail-page-next]').disabled===true&&document.querySelector('[data-list-count]').textContent==='120'})()`)
   await evaluate(`document.querySelector('.ty-task').click()`)
   await wait(`document.querySelector('.ty-detail-title')?.innerText.includes('分页样本 102')`)
   await evaluate(`document.querySelector('[data-rail-page-prev]').click()`)
   await wait(`document.querySelector('[data-rail-page-info]')?.textContent==='第 2 / 3 页'`)
   await check('1.8.3 paging the rail window never clears the selected task or its detail and inspector', `document.querySelector('.ty-detail-title').innerText.includes('分页样本 102')&&!!document.querySelector('.ty-inspector')&&!document.querySelector('.ty-task[aria-current="true"]')`)
   await check('1.8.3 task rail keeps DOM/tab order: task buttons first, then previous/next page buttons', `(()=>{const nav=document.querySelector('.ty-task-list'),pager=document.querySelector('.ty-rail-pager');const rows=[...nav.querySelectorAll('button.ty-task')];const buttons=[...pager.querySelectorAll('button')];return rows.length===50&&buttons.length===2&&(nav.compareDocumentPosition(pager)&Node.DOCUMENT_POSITION_FOLLOWING)!==0&&rows.every(b=>b.tabIndex===0)&&buttons.every(b=>b.tabIndex===0)})()`)
   // visibilitychange：隐藏时停表，回到可见立即刷新（不等轮询计时器）。
   await evaluate(`fixture.replaceTasks(JSON.parse(${JSON.stringify(savedTasks)}));fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('.ty-task')&&document.querySelectorAll('.ty-task').length<=50`)
   await evaluate(`(()=>{window.__collabVisibility='hidden';Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.__collabVisibility});fixture.calls.length=0;document.dispatchEvent(new Event('visibilitychange'));window.__collabVisibility='visible';document.dispatchEvent(new Event('visibilitychange'))})()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='snapshot')`)
   await check('1.8.3 visibilitychange back to visible triggers an immediate refresh without waiting for the poll timer', `fixture.calls.filter(c=>c.endpoint==='snapshot').length>=1&&fixture.calls[0].endpoint==='snapshot'`)
   // 1.8.4 标记已处理：构造 failed/delivery-unknown 任务；requester 点击后当前协作消失、历史档案可见、状态/事件/通知不变。
   await evaluate(`fixture.ackExpected=new Date(Date.now()-3600000).toISOString();fixture.replaceTasks([
     {id:'ack-failed',title:'样本 · 模型路由 503 的失败任务',requesterId:'sample-author',targetSessionId:'sample-reviewer',status:'failed',notificationStatus:'none',failureStage:'route',deliveryError:'model route 503',task:'样本：失败任务归档',acceptance:'归档不删事件',repoPath:'D:/sample',createdAt:new Date(Date.now()-7200000).toISOString(),updatedAt:fixture.ackExpected,events:[{id:'ack-event-1',type:'status',title:'未能唤醒',text:'model route 503',at:fixture.ackExpected,sessionId:'sample-author'},{id:'ack-event-2',type:'notification',title:'回传失败',text:'样本：通知未送达',at:fixture.ackExpected,sessionId:'sample-author'}]},
     {id:'ack-unknown',title:'样本 · 交接待核实任务',requesterId:'sample-author',targetSessionId:'sample-reviewer-b',status:'delivery-unknown',notificationStatus:'none',deliveryError:'样本：交接待核实',task:'样本：交接待核实归档',acceptance:'x',repoPath:'D:/sample',createdAt:new Date(Date.now()-5400000).toISOString(),updatedAt:new Date(Date.now()-1800000).toISOString(),events:[{id:'ack-event-3',type:'status',title:'交接待核实',text:'样本',at:new Date(Date.now()-1800000).toISOString(),sessionId:'sample-author'}]}
   ]);fixture.mount('conversation.view','sample-author')`)
   await wait(`!!document.querySelector('[data-task-id="ack-failed"]')`)
   await check('1.8.4 failed task shows one acknowledge button for the requester with archival explanation', `(()=>{const buttons=[...document.querySelectorAll('[data-acknowledge="true"]')];return buttons.length===1&&buttons[0].getAttribute('aria-label').includes('移入历史档案，不删除任务与事件')&&buttons[0].title.includes('移入历史档案，不删除任务与事件')&&buttons[0].innerText.includes('标记已处理')})()`)
   await check('1.8.4 unacknowledged failed and delivery-unknown tasks stay in current collaboration and attention stats', `(()=>{const rows=[...document.querySelectorAll('.ty-task')].map(n=>n.dataset.taskId);return rows.includes('ack-failed')&&rows.includes('ack-unknown')&&document.querySelector('[data-stat="attention"] dd').innerText==='2'})()`)
   await evaluate(`document.querySelector('.ty-task[data-task-id="ack-failed"]').click()`)
   await wait(`document.querySelector('.ty-inspector').innerText.includes('ack-failed')&&document.querySelector('.ty-main').innerText.includes('model route 503')`)
   await check('1.8.4 the acknowledge button belongs to the observed failed task and appears exactly once', `(()=>{const buttons=[...document.querySelectorAll('[data-acknowledge="true"]')];return buttons.length===1&&document.querySelector('.ty-inspector').innerText.includes('ack-failed')})()`)
   await evaluate(`document.querySelector('[data-acknowledge="true"]').click()`)
   await wait(`!!document.querySelector('[role=dialog]')`)
   await check('1.8.4 acknowledge dialog explains archival without deletion and needs no confirmation checkbox', `(()=>{const d=document.querySelector('[role=dialog]');return d.innerText.includes('移入历史档案，不删除任务与事件')&&d.innerText.includes('不会触发通知或自动续跑')&&!d.querySelector('input[type=checkbox]')})()`)
   await evaluate(`fixture.ackBefore={followups:fixture.control.reviewFollowups,spawnCalls:fixture.calls.filter(c=>c.endpoint==='collab/spawn').length,reviewCalls:fixture.calls.filter(c=>c.endpoint==='review/create').length,events:JSON.stringify(fixture.tasks.find(t=>t.id==='ack-failed').events)};document.querySelector('[role=dialog] button[type=submit]').click()`)
   await wait(`fixture.calls.some(c=>c.endpoint==='task/action'&&c.payload.action==='acknowledge')&&!document.querySelector('[data-task-id="ack-failed"]')`)
   await check('1.8.4 acknowledge sends expectedUpdatedAt for the observed requester', `(()=>{const c=fixture.calls.filter(c=>c.endpoint==='task/action'&&c.payload.action==='acknowledge').at(-1);return c.payload.taskId==='ack-failed'&&c.payload.sourceSessionId==='sample-author'&&c.payload.expectedUpdatedAt===fixture.ackExpected&&JSON.stringify(Object.keys(c.payload).sort())===JSON.stringify(['action','expectedUpdatedAt','sourceSessionId','taskId'])})()`)
   await check('1.8.4 acknowledged failed task leaves current collaboration and the success notice explains history archival', `(()=>{const rows=[...document.querySelectorAll('.ty-task')].map(n=>n.dataset.taskId);const notice=document.querySelector('.ty-notice[role=status]');return rows.includes('ack-unknown')&&!rows.includes('ack-failed')&&!!notice&&notice.innerText.includes('已标记为已处理')&&notice.innerText.includes('未删除')&&document.querySelector('[data-stat="attention"] dd').innerText==='1'})()`)
   await check('1.8.4 acknowledge keeps status, result and every event, and triggers no notification or resume', `(()=>{const t=fixture.tasks.find(t=>t.id==='ack-failed');return t.status==='failed'&&t.acknowledgedBy==='sample-author'&&!!t.acknowledgedAt&&JSON.stringify(t.events)===fixture.ackBefore.events&&fixture.control.reviewFollowups===fixture.ackBefore.followups&&fixture.calls.filter(c=>c.endpoint==='collab/spawn').length===fixture.ackBefore.spawnCalls&&fixture.calls.filter(c=>c.endpoint==='review/create').length===fixture.ackBefore.reviewCalls})()`)
   await evaluate(`[...document.querySelectorAll('.ty-areas button')].find(b=>b.innerText.includes('历史档案')).click()`)
   await wait(`!!document.querySelector('[data-task-id="ack-failed"]')`)
   await check('1.8.4 archived failed task is visible in the history archive with its original status, events and no duplicate acknowledge button', `(()=>{const rows=[...document.querySelectorAll('.ty-task')];const row=rows.find(n=>n.dataset.taskId==='ack-failed');const main=document.querySelector('.ty-main');return !!row&&row.innerText.includes('遇到问题')&&document.querySelector('.ty-layout').dataset.area==='history'&&main.innerText.includes('未能唤醒')&&main.innerText.includes('model route 503')&&document.querySelector('.ty-inspector').innerText.includes('已标记为已处理')&&document.querySelectorAll('[data-acknowledge="true"]').length===0})()`)
   await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
   await pause(120)
  await check('1.8.4 archived history view at 390px has no horizontal overflow', `document.documentElement.scrollWidth===390`)
  await evaluate(`fixture.control.effectiveModules={peerChat:false,archiveCleanup:false,roleManager:false};fixture.mount('conversation.view','sample-author')`)
  await wait(`!!document.querySelector('.ty-workflow')&&!document.querySelector('[data-pane="chat"]')`)
  await check('1.9.0 effectiveModules hides disabled peer chat tab, cleanup controls and role manager', `(()=>{const tabs=[...document.querySelectorAll('[data-pane]')].map(n=>n.dataset.pane);return !tabs.includes('chat')&&!document.querySelector('[data-archive-cleanup]')&&!document.querySelector('[data-role-manager], .ty-role-manager')})()`)
  await evaluate(`document.querySelector('[data-open-settings="true"]').click()`)
  await wait(`!!document.querySelector('[data-module-switches="true"]')`)
  await check('1.9.0 module switches remain visible in main settings even when roleManager is disabled', `(()=>{const box=document.querySelector('[data-module-switches="true"]');const keys=[...box.querySelectorAll('input[name^="modules."]')].map(n=>n.name);return box.innerText.includes('重载后生效')&&keys.join(',')==='modules.peerChat,modules.archiveCleanup,modules.roleManager'})()`)
  await evaluate(`fixture.control.effectiveModules={peerChat:true,archiveCleanup:true,roleManager:true}`)
   await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false})
   await evaluate(`delete document.visibilityState;delete window.__collabVisibility;localStorage.setItem('session-collab-theme','night')`)
   assert.deepEqual(errors, [], 'no uncaught browser exceptions')
 measurements.push({check:'no uncaught browser exceptions',passed:true})
 const report={kind:'offline-real-react-dom-with-sample-rpc',sampleNotice:'Synthetic RPC and sample tasks; this is not a live host acceptance',react:await evaluate('fixture.version'),source,serverStarted:false,downloads:false,checks:measurements.length,passed:measurements.length,failures:0,screenshots:(await fs.readdir(artifacts)).filter(name=>name.endsWith('.png')),measurements}
 await fs.writeFile(path.join(artifacts,'report.json'),JSON.stringify(report,null,2))
 console.log(JSON.stringify(report,null,2))
} finally {
 ws?.close()
 browser.kill()
}
