import path from 'node:path';
import {openShowTransaction} from './xml-copy.js';
import {parseXmlSpans,selectXmlSpans} from './xml-spans.js';
import {copyCueGraphNodeInTx} from './cue-node-copy.js';
import {editCueGraphWireInTx} from './cue-wires.js';

// Wire endpoints are zero-based indices into nodes, not node IDs.
export async function assembleCueGraphShowCopy({source,destination,sha256,name,cueId,nodes,wires=[]}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 if(!Array.isArray(nodes)||nodes.length<1||nodes.length>50||!Array.isArray(wires)||wires.length>100)throw Error('Provide 1–50 nodes and at most 100 wires');
 for(const node of nodes)if(!node||typeof node.template!=='string'||typeof node.templateSha256!=='string'||typeof node.templateName!=='string'||typeof node.templateCueId!=='string'||typeof node.nodeId!=='string')throw Error('Each node requires a template show, hash, timeline, cue ID and node ID');
 for(const node of nodes)if(node.allowOpaqueNodeText!==undefined&&typeof node.allowOpaqueNodeText!=='boolean')throw Error('allowOpaqueNodeText must be a boolean');
 for(const wire of wires)if(!wire||!Number.isInteger(wire.from)||!Number.isInteger(wire.to)||wire.from<0||wire.to<0||wire.from>=nodes.length||wire.to>=nodes.length)throw Error('Wire indices must identify supplied nodes');
 const tx=await openShowTransaction({source,sha256});
 const xml=tx.getPartText(name),root=parseXmlSpans(xml),cuePath=['sktimeline',{name:'cue',attributes:{id:cueId}}],cues=selectXmlSpans(root,cuePath),graphs=selectXmlSpans(root,[...cuePath,'graph']);
 if(root.name!=='sktimeline'||root.attributes.version!=='1'||cues.length!==1||graphs.length>1)throw Error('Target cue must occur exactly once in a version 1 timeline');
 if(graphs.length===0){
  const cue=cues[0];let modified;
  if(cue.selfClosing){const open=xml.slice(cue.start,cue.openEnd).replace(/\s*\/>$/,'>');modified=xml.slice(0,cue.start)+open+'<graph></graph></cue>'+xml.slice(cue.end);}
  else{if(!/^\s*$/.test(xml.slice(cue.openEnd,cue.closeStart)))throw Error('Graph-free target cue must be empty or contain only whitespace');modified=xml.slice(0,cue.closeStart)+'<graph></graph>'+xml.slice(cue.closeStart);}
  const checked=selectXmlSpans(parseXmlSpans(modified),[...cuePath,'graph']);if(checked.length!==1)throw Error('Could not create target graph');
  tx.setPartText(name,modified);
 }
 const added=[],warnings=[];
 for(const node of nodes){
  const copied=await copyCueGraphNodeInTx(tx,{name,cueId,template:node.template,templateSha256:node.templateSha256,templateName:node.templateName,templateCueId:node.templateCueId,nodeId:node.nodeId,allowOpaqueNodeText:node.allowOpaqueNodeText});
  added.push(copied.newNodeId);warnings.push(...copied.warnings);
 }
 for(const wire of wires){
  editCueGraphWireInTx(tx,{name,cueId,operation:'add',fromNode:added[wire.from],toNode:added[wire.to]});
 }
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-graph-'});
 return {destination,sha256:committed.sha256,nodeIds:added,warnings,wires:wires.map(w=>({fromNode:added[w.from],toNode:added[w.to]})),...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{}),note:'Assembled an offline fixture-supported cue graph. Pin compatibility, external dependencies and ShowKontrol acceptance are not validated.'};
}
