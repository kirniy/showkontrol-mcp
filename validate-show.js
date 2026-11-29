import {SaxesParser} from 'saxes';
import {readShowSnapshot,readSnapshotPart} from './xml-copy.js';
import {indexPatchRouters} from './patch-setting-to-cue.js';
import {inspectProgramBytes} from './program.js';

// Single-pass XML tree parser that also captures direct/nested text & CDATA on setting elements,
// avoiding separate parseTimeline / parseXmlSpans / graphParser / per-setting SaxesParser passes.
function parsePartTree(xml){
 if(/<!DOCTYPE/i.test(xml))throw Error('DOCTYPE is not supported');
 const parser=new SaxesParser(),stack=[];let root=null;
 parser.on('doctype',()=>{throw Error('DOCTYPE is not supported');});
 parser.on('opentag',tag=>{
  const node={name:tag.name,attributes:{...tag.attributes},children:[],text:'',captureText:tag.name==='setting'};
  if(stack.length){
   const parent=stack.at(-1);
   if(parent.captureText)node.captureText=true;
   parent.children.push(node);
  }else{
   if(root)throw Error('Multiple XML roots');
   root=node;
  }
  stack.push(node);
 });
 const appendText=v=>{
  for(let i=stack.length-1;i>=0;i--){
   const n=stack[i];
   if(!n.captureText)break;
   n.text+=v;
  }
 };
 parser.on('text',appendText);
 parser.on('cdata',appendText);
 parser.on('closetag',()=>{stack.pop();});
 parser.write(xml).close();
 if(!root||stack.length)throw Error('Incomplete XML');
 return root;
}

// Single-pass setlist parser returning both sets and the root active attribute.
function parseSetlistWithActive(xml){
 const parser=new SaxesParser(),stack=[],sets=[];let current=null,root=false,active;
 parser.on('opentag',tag=>{
  stack.push(tag.name);const path=stack.join('/');
  if(path==='sksetlist'){
   if(root||tag.attributes.version!=='2')throw Error('Expected a version 2 set list');
   root=true;active=tag.attributes.active;
  }else if(path==='sksetlist/set'){
   current={name:tag.attributes.name,tracks:[]};sets.push(current);
  }else if(path==='sksetlist/set/entry'){
   if(!tag.attributes.track)throw Error('Set list entry has no track');
   current.tracks.push(tag.attributes.track);
  }else throw Error('Unsupported set list structure');
 });
 parser.on('text',s=>{if(s.trim())throw Error('Unsupported set list text');});
 parser.on('closetag',tag=>{if(tag.name==='set')current=null;stack.pop();});
 parser.write(xml).close();
 if(!root)throw Error('Expected a version 2 set list');
 return {sets,active};
}

// Validate patch schema directly on the already-parsed XML tree (matches parsePatch rules).
function validatePatchTree(root){
 if(root.name!=='showkontrol'||root.attributes.version!=='2')throw Error('Expected a ShowKontrol version 2 patch');
 let graphCount=0,appCount=0;
 const ids=new Set();
 for(const child of root.children){
  if(child.name==='graph'){
   graphCount++;
   for(const el of child.children){
    if(el.name==='node'){
     const id=el.attributes.id;
     if(!id||ids.has(id))throw Error('Missing or duplicate node ID');
     ids.add(id);
     for(const sub of el.children){
      if(sub.name==='settings'){
       for(const s of sub.children){
        if(s.name==='setting'&&s.children.length)throw Error('Nested setting content is unsupported');
       }
      }
     }
    }
   }
  }else if(child.name==='appSettings'){
   appCount++;
   for(const s of child.children){
    if(s.name==='setting'&&s.children.length)throw Error('Nested setting content is unsupported');
   }
  }
 }
 if(graphCount!==1||appCount!==1)throw Error('Expected one graph and one appSettings element');
}

// Pre-index router names from an already-parsed patch.skf tree (matches indexPatchRouters rules).
function indexPatchRoutersFromTree(patchRoot){
 const graphs=patchRoot.children.filter(c=>c.name==='graph');
 if(patchRoot.name!=='showkontrol'||patchRoot.attributes.version!=='2'||graphs.length!==1){
  return {counts:null,error:'Invalid destination patch for router target'};
 }
 const nodes=graphs[0].children.filter(n=>n.name==='node');
 const idCounts=new Map();
 for(const n of nodes)if(n.attributes.id!==undefined)idCounts.set(n.attributes.id,(idCounts.get(n.attributes.id)??0)+1);
 const counts=new Map();
 for(const router of nodes){
  if(router.attributes.type!=='router')continue;
  const scopes=router.children.filter(n=>n.name==='settings');
  const names=scopes.flatMap(n=>n.children.filter(c=>c.name==='setting'&&c.attributes.key==='router.name'));
  if(!/^n\d+$/.test(router.attributes.id||'')||idCounts.get(router.attributes.id)!==1||scopes.length!==1||names.length!==1||Object.keys(names[0].attributes).length!==1||names[0].children.length){
   return {counts:null,error:'Invalid destination router structure for router target'};
  }
  const routerName=names[0].text;
  if(!routerName||routerName.trim()!==routerName)return {counts:null,error:'Invalid destination router name for router target'};
  counts.set(routerName,(counts.get(routerName)??0)+1);
 }
 return {counts,error:null};
}

// Collect stored_stopped_cue_node warnings from an already-parsed timeline tree (zero extra SAX parses).
function storedStoppedWarningsFromTree(part,root){
 const warnings=[];
 let cueIndex=0;
 for(const cue of root.children){
  if(cue.name!=='cue')continue;
  for(const graph of cue.children){
   if(graph.name!=='graph')continue;
   for(const node of graph.children){
    if(node.name!=='node')continue;
    let stoppedSetting=false;
    for(const sub of node.children){
     if(sub.name!=='settings')continue;
     for(const s of sub.children){
      if(s.name==='setting'&&s.attributes.key==='node.stopped'&&!s.children.length&&Object.keys(s.attributes).length===1&&s.text==='true'){
       stoppedSetting=true;break;
      }
     }
     if(stoppedSetting)break;
    }
    if(node.attributes.stopped==='1'||stoppedSetting){
     warnings.push({code:'stored_stopped_cue_node',severity:'warning',scope:{part,path:'sktimeline/cue/graph',cueIndex,...(cue.attributes.id?{cueId:cue.attributes.id}:{}),nodeId:node.attributes.id??null},message:'A cue graph node explicitly stores a stopped value; other stored values may conflict. Its active state and effect on cue execution are not established'});
    }
   }
  }
  cueIndex++;
 }
 return warnings;
}

// This checks references and identifiers in supported native XML, not app behavior.
export async function validateShow({file}){
 const snapshot=await readShowSnapshot({file});
 const diagnostics=[],coverage=[],timelines=[],timelineNameCounts=new Map(),setlists=[],routerTargets=[],nodeRouterTargetCounts=new Map(),nodeIds=new Map();
 const add=(code,scope,message,severity='error')=>diagnostics.push({code,severity,scope,message});
 const recordRouterTarget=entry=>{
  routerTargets.push(entry);
  if(entry.node)nodeRouterTargetCounts.set(entry.node,(nodeRouterTargetCounts.get(entry.node)??0)+1);
 };
 // The wire tools refuse to edit a connection stored twice and to add a self wire; how the app treats them is unknown.
 const checkWireShapes=(connections,graphScope)=>{
  const seen=new Map();
  for(const c of connections){
   const key=JSON.stringify(['fromNode','fromPin','toNode','toPin'].map(k=>c[k]??null));seen.set(key,(seen.get(key)??0)+1);
   if(c.fromNode&&c.fromNode===c.toNode)add('self_connection',{...graphScope,nodeId:c.fromNode,fromPin:c.fromPin??null,toPin:c.toPin??null},'Connection joins a node to itself','warning');
  }
  for(const [key,count] of seen)if(count>1){const [fromNode,fromPin,toNode,toPin]=JSON.parse(key);add('duplicate_connection',{...graphScope,fromNode,fromPin,toNode,toPin},`Connection occurs ${count} times`,'warning');}
 };
 const number=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
 const validateTimelineCues=(root,baseScope,basePath,partCoverage)=>{
  const containers=[];
  const cues=[];
  for(const n of root.children){
   if(n.name==='layers')containers.push(n);
   else if(n.name==='cue')cues.push(n);
  }
  const layerCount=containers.length===1?containers[0].children.filter(child=>child.name==='layer').length:0;
  // The cue tools select a cue by an ID that occurs once among the direct cues.
  const cueIds=new Map();for(const cue of cues)if(cue.attributes.id!==undefined)cueIds.set(cue.attributes.id,(cueIds.get(cue.attributes.id)??0)+1);
  for(const [cueId,count] of cueIds)if(count>1)add('duplicate_cue_id',{...baseScope,path:`${basePath}/cue`,cueId},`Cue ID occurs ${count} times among the direct cues`);
  for(const [index,cue] of cues.entries()){
   const cueScope={...baseScope,path:`${basePath}/cue`,cueIndex:index,...(cue.attributes.id?{cueId:cue.attributes.id}:{})};
   for(const field of ['layer','startMs','lenMs']){
    const value=cue.attributes[field],fieldScope={...cueScope,field,value:value??null};
    if(value===undefined){if(partCoverage.status==='checked')partCoverage.status='partial';add('missing_cue_field',fieldScope,'Cue field is missing; this variant is not checked','warning');continue;}
    const n=Number(value);
    if(!number.test(value)||!Number.isFinite(n)||(field==='layer'&&(!Number.isInteger(n)||n<0))||(field==='startMs'&&n<0)||(field==='lenMs'&&n<=0)){
     add('invalid_cue_field',fieldScope,'Cue field does not meet the supported numeric constraints');continue;
    }
    if(field==='layer'){
     if(containers.length!==1){if(partCoverage.status==='checked')partCoverage.status='partial';add('ambiguous_cue_layers',fieldScope,'A single direct layers element is required to check the cue layer','warning');}
     else if(n>=layerCount)add('invalid_cue_field',fieldScope,'Cue layer is outside the direct layer count');
    }
   }
  }
  const visit=(node,path)=>{for(const child of node.children){const childPath=`${path}/${child.name}`;if(child.name==='cue'&&node!==root){if(partCoverage.status==='checked')partCoverage.status='partial';add('unsupported_cue',{...baseScope,path:childPath,...(child.attributes.id?{cueId:child.attributes.id}:{})},'Nested cue timing and layer are not checked','warning');}visit(child,childPath);}};
  visit(root,basePath);
 };
 const collectGraphRouterTargets=(graph,graphScope)=>{
  const path=[graph];
  const visit=element=>{
   if(element.name==='setting'&&element.attributes.key==='route.router_target'){
    const node=path[1]?.name==='node'?path[1]:null;
    const placed=path.length===4&&path[0].name==='graph'&&path[1].name==='node'&&path[2].name==='settings'&&path[3].name==='setting';
    recordRouterTarget({scope:{...graphScope,nodeId:node?.attributes.id??null},node,nodeType:node?.attributes.type,placed,tag:element,value:element.text,nested:element.children.length>0});
   }
   for(const child of element.children){path.push(child);visit(child);path.pop();}
  };
  visit(graph);
 };
 const validateDirectGraph=(graph,graphScope,partName,{checkPins=true,checkNested=false}={})=>{
  const local=new Set(),connections=[];
  for(const child of graph.children){
   if(child.name==='node'){
    const id=child.attributes.id;
    if(!id){add('missing_node_id',graphScope,'Graph node has no ID');continue;}
    if(nodeIds.has(id))add('duplicate_node_id',{...graphScope,nodeId:id},`Node ID also occurs in ${nodeIds.get(id)}`);else nodeIds.set(id,partName);
    local.add(id);
   }else if(child.name==='connection'){
    connections.push(child.attributes);
   }
  }
  checkWireShapes(connections,graphScope);
  for(const connection of connections){
   for(const endpoint of ['fromNode','toNode'])if(!connection[endpoint]||!local.has(connection[endpoint]))add('unknown_wire_endpoint',{...graphScope,endpoint,nodeId:connection[endpoint]??null},'Connection endpoint is not a node in this graph');
   if(checkPins)for(const pin of ['fromPin','toPin'])if(!/^\d+$/.test(connection[pin]??''))add('invalid_wire_pin',{...graphScope,pin,value:connection[pin]??null},'Connection pin must contain digits');
  }
  if(checkNested){
   const visit=n=>{for(const c of n.children){if(['graph','node','connection'].includes(c.name))add('unsupported_graph_structure',graphScope,`Nested ${c.name} is not checked`,'warning');visit(c);}};
   for(const c of graph.children){if(c.name==='graph')add('unsupported_graph_structure',graphScope,'Nested graph is not checked','warning');visit(c);}
  }
 };

 const names=new Map();for(const part of snapshot.parts)names.set(part.name,(names.get(part.name)||0)+1);
 for(const [name,count] of names)if(count>1)add('duplicate_part',{part:name},`Part name occurs ${count} times`);
 const programParts=snapshot.parts.filter(p=>p.name.toLowerCase()==='content/program.skpr');
 if(programParts.length>1&&new Set(programParts.map(p=>p.name)).size>1)add('duplicate_part',{part:'content/Program.skpr'},`Program part occurs ${programParts.length} times, ignoring case`);

 let patchRouterIndex=null;
 const patchMatches=snapshot.parts.filter(p=>p.name==='patch.skf');
 const patchValidUnique=patchMatches.length===1&&patchMatches[0].valid;

 for(const part of snapshot.parts){
  const scope={part:part.name};
  if(!part.valid){coverage.push({...scope,status:'invalid_checksum'});add('invalid_md5',scope,'Part checksum does not match');continue;}
  if(names.get(part.name)>1||(part.name.toLowerCase()==='content/program.skpr'&&programParts.length>1)){coverage.push({...scope,status:'duplicate_name'});continue;}
  if(/\.skpr$/i.test(part.name)){
   const partCoverage={...scope,status:'partial'};coverage.push(partCoverage);
   if(part.name.toLowerCase()!=='content/program.skpr')add('unknown_program_part',scope,'Program part is at an unverified path','warning');
   try{
    const program=inspectProgramBytes(part.bytes);
    add('unverified_program_semantics',scope,'Program outer structure and selected timeline and graph fields are checked; application behavior, item order and media are not validated','warning');
    const xml=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(part.bytes),root=parsePartTree(xml);
    for(const item of program.items){
     const itemNode=root.children[item.index];
     if(item.hasGraph){
      const graph=itemNode.children.find(child=>child.name==='graph');
      const graphScope={...scope,path:'skprogram/item/graph',itemIndex:item.index};
      for(const warning of storedStoppedWarningsFromTree(part.name,{children:[{name:'cue',attributes:{},children:[graph]}]})){
       diagnostics.push({...warning,scope:{...graphScope,nodeId:warning.scope.nodeId},message:'A Program item graph node explicitly stores a stopped value; other stored values may conflict. Its active state and effect on execution are not established'});
      }
      add('unsupported_graph',graphScope,'Only direct node IDs, connection endpoints, numeric pins and router targets are checked; other graph contents are not checked','warning');
      collectGraphRouterTargets(graph,graphScope);
      validateDirectGraph(graph,graphScope,part.name,{checkPins:true,checkNested:true});
     }
     if(item.hasTimeline){
      const timelineScope={...scope,itemIndex:item.index},basePath='skprogram/item/sktimeline';
      const timeline=itemNode.children.find(child=>child.name==='sktimeline');
      add('unsupported_timeline',{...timelineScope,path:basePath},'Cue timing, layers, and direct cue graph IDs and wires are checked; other timeline contents and runtime behavior are not checked','warning');
      if(timeline.name!=='sktimeline'||timeline.attributes.version!=='1'){
       add('invalid_native_xml',{...timelineScope,path:basePath},'Expected a version 1 sktimeline');continue;
      }
      for(const warning of storedStoppedWarningsFromTree(part.name,timeline)){
       diagnostics.push({...warning,scope:{...timelineScope,...warning.scope,path:`${basePath}/cue/graph`}});
      }
      validateTimelineCues(timeline,timelineScope,basePath,partCoverage);
      const cueIndexMap=new Map();
      let cIdx=0;
      for(const ch of timeline.children)if(ch.name==='cue')cueIndexMap.set(ch,cIdx++);
      const visitGraphs=(node,path,cue)=>{
       for(const child of node.children){
        const childPath=`${path}/${child.name}`,directCue=node===timeline&&child.name==='cue';
        const currentCue=directCue?child:cue;
        if(child.name==='graph'){
         const cueIndex=currentCue?(cueIndexMap.get(currentCue)??-1):-1;
         const graphScope={...timelineScope,path:childPath,...(cueIndex>=0?{cueIndex}:{}),...(currentCue?.attributes.id?{cueId:currentCue.attributes.id}:{})};
         const supported=node===currentCue&&cueIndex>=0;
         if(!supported)add('unsupported_graph',graphScope,'Graph path is unsupported; graph contents are not checked','warning');
         else{
          collectGraphRouterTargets(child,graphScope);
          validateDirectGraph(child,graphScope,part.name,{checkPins:true,checkNested:true});
         }
        }else visitGraphs(child,childPath,currentCue);
       }
      };
      visitGraphs(timeline,basePath,null);
     }
    }
   }catch(error){partCoverage.status='invalid';add('invalid_native_xml',scope,error.message);}
   continue;
  }
  if(!/\.(?:skf|sktl|sksc|skls)$/i.test(part.name)){coverage.push({...scope,status:'ignored'});continue;}
  const isSksc=/\.sksc$/i.test(part.name),isSktl=/\.sktl$/i.test(part.name),isSkls=/\.skls$/i.test(part.name),isSkf=/\.skf$/i.test(part.name);
  const partCoverage={...scope,status:isSksc?'partial':'checked'};coverage.push(partCoverage);
  if(isSksc)add('unverified_scene_schema',scope,'Scene schema is not validated; graph IDs and connections are checked when present','warning');
  let xml;
  try{xml=readSnapshotPart({snapshot,name:part.name}).text;if(/<!DOCTYPE/i.test(xml))throw Error('DOCTYPE is not supported');}
  catch(error){partCoverage.status='invalid';add('invalid_part',scope,error.message);continue;}
  try{
   if(isSkls){
    const {sets,active}=parseSetlistWithActive(xml);setlists.push({part:part.name,sets});
    // Static R27 evidence reads active as a zero-based set index (see remove_set); how the app treats another value is unknown.
    if(active!==undefined&&!(/^(0|[1-9]\d*)$/.test(active)&&Number(active)<sets.length))add('unsupported_active_set',{...scope,value:active,sets:sets.length},'Set list active attribute is not the zero-based index of an existing set','warning');
    continue;
   }
   const root=parsePartTree(xml);
   if(isSktl){
    if(root.name!=='sktimeline'||root.attributes.version!=='1')throw Error('Expected a version 1 sktimeline');
    const name=root.attributes.name??'';
    timelines.push({part:part.name,name});
    timelineNameCounts.set(name,(timelineNameCounts.get(name)??0)+1);
    diagnostics.push(...storedStoppedWarningsFromTree(part.name,root));
    validateTimelineCues(root,scope,'sktimeline',partCoverage);
   }
   if(isSkf){
    try{validatePatchTree(root);}catch(error){partCoverage.status='invalid';add('invalid_patch',scope,error.message);}
    if(part.name==='patch.skf'&&patchValidUnique)patchRouterIndex=indexPatchRoutersFromTree(root);
   }
   // Single-pass walk of the parsed tree to extract graphs, reject nested graphs, and collect router targets.
   const parsedGraphs=[];
   const walkGraphs=(node,parent,pathStr,inGraph)=>{
    if(node.name==='graph'){
     if(inGraph)throw Error('Nested graphs are unsupported');
     const supported=(isSkf&&pathStr==='showkontrol/graph')||(isSktl&&pathStr==='sktimeline/cue/graph');
     const graphScope={part:part.name,path:pathStr,...(parent?.name==='cue'&&parent.attributes.id?{cueId:parent.attributes.id}:{})};
     parsedGraphs.push({node,scope:graphScope,supported});
     if(supported)collectGraphRouterTargets(node,graphScope);
     for(const child of node.children)walkGraphs(child,node,`${pathStr}/${child.name}`,true);
     return;
    }
    for(const child of node.children)walkGraphs(child,node,`${pathStr}/${child.name}`,inGraph);
   };
   walkGraphs(root,null,root.name,false);
   for(const g of parsedGraphs){
    if(!g.supported){if(partCoverage.status==='checked')partCoverage.status='partial';add('unsupported_graph',g.scope,'Graph path is unsupported; router target and pin checks are incomplete','warning');}
    validateDirectGraph(g.node,g.scope,part.name,{checkPins:g.supported,checkNested:false});
   }
  }catch(error){partCoverage.status='invalid';add('invalid_native_xml',scope,error.message);}
 }

 if(routerTargets.length){
  if(!patchValidUnique){
   patchRouterIndex={counts:null,error:'Destination patch is missing, ambiguous or has an invalid checksum'};
  }else if(!patchRouterIndex){
   patchRouterIndex=indexPatchRouters(snapshot);
  }
  for(const target of routerTargets){
   const {scope,value,tag,nested,nodeType,node,placed}=target;
   if(!placed||(node&&nodeRouterTargetCounts.get(node)>1)||nodeType!=='action'||nested||Object.keys(tag.attributes).length!==1||!value||value.trim()!==value){
    add('invalid_router_target',scope,'Router target setting is invalid');continue;
   }
   if(patchRouterIndex.error){
    add('invalid_router_target',scope,`Router target could not be checked: ${patchRouterIndex.error}`);
   }else{
    const count=patchRouterIndex.counts.get(value)??0;
    if(count===0)add('missing_router_target',scope,'Router target does not match a router name');
    else if(count>1)add('ambiguous_router_target',scope,'Router target matches multiple router names');
   }
  }
 }

 for(const setlist of setlists)for(const set of setlist.sets)for(const track of set.tracks){
  const count=timelineNameCounts.get(track)??0,scope={part:setlist.part,set:set.name,track};
  if(count===0)add('missing_track',scope,'Set track does not match a timeline name');
  else if(count>1)add('ambiguous_track',scope,`Set track matches ${count} timelines`);
 }
 return {file,sha256:snapshot.sha256,coverage,diagnostics,note:'Checks native XML references only; ShowKontrol compatibility is not validated.'};
}
