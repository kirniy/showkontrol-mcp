import path from 'node:path';
import {openShowTransaction,inspectXml} from './xml-copy.js';
import {parseXmlSpans,selectXmlSpans} from './xml-spans.js';
import {copyCueGraphNodeInTx} from './cue-node-copy.js';
import {copyPatchNodeToCueInTx} from './patch-node-to-cue.js';
import {editCueGraphWireInTx} from './cue-wires.js';

function validateMixedArgs({nodes,wires}){
 if(!Array.isArray(nodes)||nodes.length<1||nodes.length>50||!Array.isArray(wires)||wires.length>100)throw Error('Provide 1–50 nodes and at most 100 wires');
 for(const n of nodes){
  if(!n||!['cue','patch'].includes(n.kind)||typeof n.template!=='string'||typeof n.templateSha256!=='string'||typeof n.nodeId!=='string')throw Error('Each node requires its kind, template, hash and node ID');
  if(n.allowOpaqueNodeText!==undefined&&typeof n.allowOpaqueNodeText!=='boolean')throw Error('allowOpaqueNodeText must be a boolean');
  if(n.kind==='cue'&&(typeof n.templateName!=='string'||typeof n.templateCueId!=='string'))throw Error('Cue donors require a timeline and cue ID');
  if(n.kind==='patch'&&!['skf','skshow'].includes(n.templateFormat))throw Error('Patch donors require a supported template format');
 }
 for(const w of wires)if(!w||!Number.isInteger(w.from)||!Number.isInteger(w.to)||w.from<0||w.to<0||w.from>=nodes.length||w.to>=nodes.length)throw Error('Wire indices must identify supplied nodes');
}

export async function assembleMixedCueGraphInTx(tx,{name,cueId,nodes,wires=[]}){
 validateMixedArgs({nodes,wires});
 const xml=tx.getPartText(name),root=parseXmlSpans(xml),cuePath=['sktimeline',{name:'cue',attributes:{id:cueId}}],cues=selectXmlSpans(root,cuePath),graphs=selectXmlSpans(root,[...cuePath,'graph']);
 if(root.name!=='sktimeline'||root.attributes.version!=='1'||cues.length!==1||graphs.length>1)throw Error('Target cue must occur exactly once in a version 1 timeline');
 if(!graphs.length){
  const cue=cues[0];let modified;
  if(cue.selfClosing){const open=xml.slice(cue.start,cue.openEnd).replace(/\s*\/>$/,'>');modified=xml.slice(0,cue.start)+open+'<graph></graph></cue>'+xml.slice(cue.end);}
  else{if(!/^\s*$/.test(xml.slice(cue.openEnd,cue.closeStart)))throw Error('Graph-free cue must be empty or contain only whitespace');modified=xml.slice(0,cue.closeStart)+'<graph></graph>'+xml.slice(cue.closeStart);}
  if(selectXmlSpans(parseXmlSpans(modified),[...cuePath,'graph']).length!==1)throw Error('Could not create target graph');
  tx.setPartText(name,modified);
 }
 const added=[],warnings=[],prototypeNotes=new Set();
 for(const n of nodes){
  const common={name,cueId,template:n.template,templateSha256:n.templateSha256,nodeId:n.nodeId,allowOpaqueNodeText:n.allowOpaqueNodeText};
  const copied=n.kind==='cue'?await copyCueGraphNodeInTx(tx,{...common,templateName:n.templateName,templateCueId:n.templateCueId}):await copyPatchNodeToCueInTx(tx,{...common,templateFormat:n.templateFormat});
  added.push(copied.newNodeId);warnings.push(...copied.warnings);if(copied.note.includes('patch prototypes only'))prototypeNotes.add(copied.note);
 }
 for(const w of wires){
  editCueGraphWireInTx(tx,{name,cueId,operation:'add',fromNode:added[w.from],toNode:added[w.to]});
 }
 const checkedDonors=new Map();
 for(const n of nodes){
  if(checkedDonors.has(n.template)){if(checkedDonors.get(n.template)!==n.templateSha256)throw Error('Donor changed since inspection');continue;}
  const actual=(await inspectXml({file:n.template})).sha256;
  if(actual!==n.templateSha256)throw Error('Donor changed since inspection');
  checkedDonors.set(n.template,actual);
 }
 return {nodeIds:added,warnings,wires:wires.map(w=>({fromNode:added[w.from],toNode:added[w.to]})),note:['Assembled an offline cue graph from existing nodes. Behavior in cue graphs, dependencies and ShowKontrol acceptance are not validated.',...prototypeNotes].join(' ')};
}

// nodes use {kind:'cue'|'patch',template,templateSha256,nodeId,...}; wire endpoints index nodes.
export async function assembleMixedCueGraphShowCopy({source,destination,sha256,name,cueId,nodes,wires=[]}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 validateMixedArgs({nodes,wires});
 const tx=await openShowTransaction({source,sha256});
 const assembled=await assembleMixedCueGraphInTx(tx,{name,cueId,nodes,wires});
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-mixed-'});
 return {destination,sha256:committed.sha256,...assembled,...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{})};
}
