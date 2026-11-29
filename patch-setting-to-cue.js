import {SaxesParser} from 'saxes';
import {inspectXml,readShowSnapshot,readSnapshotPart,editShowPart} from './xml-copy.js';
import {parseXmlSpans,selectXmlSpans} from './xml-spans.js';
import {hasXmlReference} from './xml-references.js';
import {maskOpaqueNodeText,opaqueNodeWarnings} from './opaque-node-text.js';

function scalarValue(xml){
 let value='',depth=0;
 const p=new SaxesParser();
 p.on('opentag',()=>{if(++depth>1)throw Error('Nested setting content is unsupported');});
 p.on('text',s=>value+=s);p.on('cdata',s=>value+=s);
 p.on('closetag',()=>depth--);
 p.write(xml).close();
 return value;
}

// Pre-index all router names in patch.skf in a single O(N) pass.
export function indexPatchRouters(snapshot){
 let patchXml;
 try{patchXml=readSnapshotPart({snapshot,name:'patch.skf'}).text;}
 catch(error){return {counts:null,error:error.message};}
 let patchRoot;
 try{patchRoot=parseXmlSpans(patchXml);}
 catch(error){return {counts:null,error:error.message};}
 const graphs=selectXmlSpans(patchRoot,['showkontrol','graph']);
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
  let routerName;
  try{routerName=scalarValue(patchXml.slice(names[0].start,names[0].end));}
  catch(error){return {counts:null,error:error.message};}
  if(!routerName||routerName.trim()!==routerName)return {counts:null,error:'Invalid destination router name for router target'};
  counts.set(routerName,(counts.get(routerName)??0)+1);
 }
 return {counts,error:null};
}

export function validateRouterTargetWithIndex(index,value){
 if(index.error)throw Error(index.error);
 if((index.counts.get(value)??0)!==1)throw Error('Router target must match exactly one router name in the destination patch');
}

export function validateRouterTarget(target,value){
 const index=target?.patchRouterIndex??indexPatchRouters(target);
 validateRouterTargetWithIndex(index,value);
}

// A copied node keeps its route.router_target; check it as copy_cue_graph_show_copy does, so the copy does not fail validation.
export function validateCopiedRouterTargets(target,nodeXml,routerIndex){
 const node=parseXmlSpans(nodeXml),all=[],collect=n=>{if(n.name==='setting'&&n.attributes.key==='route.router_target')all.push(n);for(const c of n.children)collect(c);};collect(node);
 const direct=node.children.filter(c=>c.name==='settings').flatMap(c=>c.children.filter(s=>s.name==='setting'&&s.attributes.key==='route.router_target'));
 if(direct.length>1||all.length!==direct.length)throw Error('Invalid router target setting');
 for(const setting of direct){
  const value=scalarValue(nodeXml.slice(setting.start,setting.end));
  if(node.attributes.type!=='action'||!value||value.trim()!==value||Object.keys(setting.attributes).length!==1)throw Error('Invalid router target setting');
  if(routerIndex)validateRouterTargetWithIndex(routerIndex,value);
  else validateRouterTarget(target,value);
 }
}

function applyCopyPatchSetting({xml,donorXml,name,cueId,nodeId,templateNodeId,key,allowOpaqueNodeText,validateTarget}){
 const donorRoot=parseXmlSpans(donorXml),donorNodePath=['showkontrol','graph',{name:'node',attributes:{id:templateNodeId}}],donorNodes=selectXmlSpans(donorRoot,donorNodePath),donorSettings=selectXmlSpans(donorRoot,[...donorNodePath,'settings',{name:'setting',attributes:{key}}]);
 if(donorRoot.name!=='showkontrol'||donorRoot.attributes.version!=='2'||donorNodes.length!==1||donorSettings.length!==1)throw Error('Template node and setting must each occur exactly once');
 const donorNode=donorNodes[0],donorType=donorNode.attributes.type,donorKind=donorNode.attributes.kind,isTypedKind=(donorType==='processor'&&donorKind==='')||(donorType==='generator'&&donorKind==='OSC');
 if(!['trigger','action'].includes(donorType)&&!isTypedKind)throw Error('Only action, trigger, Script processor and OSC generator settings are supported');
 const selected=donorSettings[0],settingXml=donorXml.slice(selected.start,selected.end),value=scalarValue(settingXml);
 if(key==='route.router_target'){
  if(donorNode.attributes.type!=='action'||!value||value.trim()!==value||Object.keys(selected.attributes).length!==1||(!/^n\d+$/.test(value)&&hasXmlReference(settingXml,/(^|[^A-Za-z0-9_])n\d+([^A-Za-z0-9_]|$)/)))throw Error('Invalid router target setting');
  validateTarget(value);
 }else {
  const masked=maskOpaqueNodeText(donorXml,donorNode,allowOpaqueNodeText),scanned=masked.masked.slice(selected.start-donorNode.start,selected.end-donorNode.start);
  if(hasXmlReference(scanned,/(^|[^A-Za-z0-9_])n\d+([^A-Za-z0-9_]|$)/))throw Error('Setting contains unsupported node references');
 }
 const root=parseXmlSpans(xml),cuePath=['sktimeline',{name:'cue',attributes:{id:cueId}}],nodePath=[...cuePath,'graph',{name:'node',attributes:{id:nodeId}}],nodes=selectXmlSpans(root,nodePath),scopes=selectXmlSpans(root,[...nodePath,'settings']),existing=selectXmlSpans(root,[...nodePath,'settings',{name:'setting',attributes:{key}}]);
 if(root.name!=='sktimeline'||root.attributes.version!=='1'||selectXmlSpans(root,cuePath).length!==1||nodes.length!==1||scopes.length!==1||existing.length>1)throw Error('Target cue, node and settings must be unique');
 if(nodes[0].attributes.type!==donorType)throw Error('Template and target node types must match');
 if(isTypedKind&&nodes[0].attributes.kind!==donorKind)throw Error('Template and target node kinds must match');
 let modified;
 if(existing.length){const old=existing[0];modified=xml.slice(0,old.start)+settingXml+xml.slice(old.end);}
 else{const scope=scopes[0];if(scope.selfClosing){const open=xml.slice(scope.start,scope.openEnd).replace(/\s*\/>$/,'>');modified=xml.slice(0,scope.start)+open+settingXml+'</settings>'+xml.slice(scope.end);}else modified=xml.slice(0,scope.closeStart)+settingXml+xml.slice(scope.closeStart);}
 const checked=selectXmlSpans(parseXmlSpans(modified),[...nodePath,'settings',{name:'setting',attributes:{key}}]);
 if(checked.length!==1||scalarValue(modified.slice(checked[0].start,checked[0].end))!==value)throw Error('Copied setting could not be verified');
 const masked=maskOpaqueNodeText(donorXml,donorNode,allowOpaqueNodeText),warnings=opaqueNodeWarnings([{nodeId:templateNodeId,keys:masked.keys.filter(k=>k===key)}],name,cueId,{[templateNodeId]:nodeId});
 return {modified,value,replaced:existing.length===1,warnings};
}

function validateCopyPatchSettingArgs({name,cueId,nodeId,templateFormat,templateNodeId,key,allowOpaqueNodeText}){
 if(allowOpaqueNodeText!==undefined&&typeof allowOpaqueNodeText!=='boolean')throw Error('allowOpaqueNodeText must be a boolean');
 if(key==='node.stopped')throw Error('Cannot copy node.stopped from a patch; use the cue node stopped-state tool');
 if(!name?.toLowerCase().endsWith('.sktl')||typeof cueId!=='string'||!cueId||!/^n\d+$/.test(nodeId||'')||!/^n\d+$/.test(templateNodeId||'')||!/^[A-Za-z0-9_.:-]+$/.test(key||''))throw Error('Valid timeline, cue, node IDs and key are required');
 if(!['skf','skshow'].includes(templateFormat))throw Error('Template format must be skf or skshow');
}

export async function copyPatchSettingToCueInTx(tx,{name,cueId,nodeId,template,templateFormat,templateSha256,templateNodeId,key,allowOpaqueNodeText}){
 validateCopyPatchSettingArgs({name,cueId,nodeId,templateFormat,templateNodeId,key,allowOpaqueNodeText});
 let donorXml;
 if(templateFormat==='skf'){donorXml=(await tx.getDonorXml(template,templateSha256)).xml;}
 else{donorXml=await tx.getDonorShowPart(template,templateSha256,'patch.skf');}
 const xml=tx.getPartText(name);
 const validateTarget=value=>{
  tx.patchRouterIndex??=indexPatchRouters(tx.snapshotView());
  validateRouterTargetWithIndex(tx.patchRouterIndex,value);
 };
 const {modified,value,replaced,warnings}=applyCopyPatchSetting({xml,donorXml,name,cueId,nodeId,templateNodeId,key,allowOpaqueNodeText,validateTarget});
 tx.setPartText(name,modified);
 return {cueId,nodeId,templateNodeId,key,value,replaced,warnings};
}

export async function copyPatchSettingToCueShowCopy({source,destination,sha256,name,cueId,nodeId,template,templateFormat,templateSha256,templateNodeId,key,allowOpaqueNodeText}){
 validateCopyPatchSettingArgs({name,cueId,nodeId,templateFormat,templateNodeId,key,allowOpaqueNodeText});
 const target=await readShowSnapshot({file:source});if(target.sha256!==sha256)throw Error('Source changed since inspection');if(!target.parts.every(p=>p.valid))throw Error('A part MD5 does not match');
 let donorXml,donorSha;
 if(templateFormat==='skf'){const donor=await inspectXml({file:template});donorXml=donor.xml;donorSha=donor.sha256;}
 else{const donor=await readShowSnapshot({file:template});if(!donor.parts.every(p=>p.valid))throw Error('A template part MD5 does not match');donorXml=readSnapshotPart({snapshot:donor,name:'patch.skf'}).text;donorSha=donor.sha256;}
 if(donorSha!==templateSha256)throw Error('Template changed since inspection');
 const xml=readSnapshotPart({snapshot:target,name}).text;
 const {modified,value,replaced,warnings}=applyCopyPatchSetting({xml,donorXml,name,cueId,nodeId,templateNodeId,key,allowOpaqueNodeText,validateTarget:v=>validateRouterTarget(target,v)});
 const result=await editShowPart({source,destination,sha256,name,edits:[{find:xml,replace:modified}]});
 return {...result,cueId,nodeId,templateNodeId,key,value,replaced,warnings,note:'Copied a setting from a patch node into an offline cue node. Values, external dependencies and ShowKontrol acceptance are not validated.'};
}
