import path from 'node:path';
import {openShowTransaction,inspectShow} from './xml-copy.js';
import {parseXmlSpans} from './xml-spans.js';
import {parseSetlist} from './setlist.js';
import {SaxesParser} from 'saxes';

function changeAttribute(xml,node,key,value){
 const opening=xml.slice(node.start,node.openEnd), re=/\s+([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g;
 const matches=[...opening.matchAll(re)].filter(m=>m[1]===key);
 if(matches.length!==1)throw Error(`Unsupported ${key} attribute serialization`);
 const m=matches[0], quote=m[2][0], escaped=value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;').replaceAll('\t','&#x9;').replaceAll('\n','&#xA;').replaceAll('\r','&#xD;');
 const at=node.start+m.index+m[0].indexOf(quote)+1;
 return {start:at,end:at+m[2].length-2,value:escaped};
}
function apply(xml,edits){for(const e of edits.sort((a,b)=>b.start-a.start))xml=xml.slice(0,e.start)+e.value+xml.slice(e.end);return xml;}
function checkReferences(xml,part,oldName,{timeline=false,setlist=false}={}){
 const pattern=new RegExp(oldName.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i'),parser=new SaxesParser(),stack=[];
 const check=value=>{if(pattern.test(value))throw Error(`Track name has an unsupported reference in ${part}`);};
 parser.on('doctype',()=>{throw Error(`Unsupported XML in ${part}`);});
 parser.on('opentag',tag=>{
  const path=[...stack.map(n=>n.name),tag.name].join('/');
  for(const [key,value] of Object.entries(tag.attributes)){
   if(timeline&&path==='sktimeline'&&key==='name'&&value===oldName)continue;
   if(setlist&&path==='sksetlist/set/entry'&&key==='track'&&value===oldName)continue;
   check(value);
  }
  stack.push({name:tag.name,text:''});
 });
 parser.on('text',text=>{if(stack.length)stack.at(-1).text+=text;});
 parser.on('cdata',text=>{if(stack.length)stack.at(-1).text+=text;});
 parser.on('comment',check);
 parser.on('processinginstruction',instruction=>check(`${instruction.target} ${instruction.body}`));
 parser.on('closetag',()=>{const node=stack.pop();check(node.text);if(stack.length)stack.at(-1).text+=node.text;});
 parser.write(xml).close();
}
export async function renameShowTrackCopy({source,destination,sha256,oldName,newName}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 if(typeof oldName!=='string'||!oldName||typeof newName!=='string'||!newName.trim()||/[\x00-\x1f\ufffe\uffff]/u.test(newName))throw Error('Valid track names are required');
 if(oldName===newName)throw Error('Track rename must make a change');
 const tx=await openShowTransaction({source,sha256});
 if(new Set(tx.parts.map(p=>p.name)).size!==tx.parts.length)throw Error('Duplicate part names');
 const timelines=tx.parts.filter(p=>p.name.toLowerCase().endsWith('.sktl')).map(p=>{const xml=tx.getPartText(p.name),root=parseXmlSpans(xml);if(root.name!=='sktimeline'||root.attributes.version!=='1'||typeof root.attributes.name!=='string'||!root.attributes.name)throw Error('Unsupported timeline structure');return {name:p.name,xml,root};});
 const selected=timelines.filter(t=>t.root.attributes.name===oldName);
 if(selected.length!==1)throw Error('Old track name must identify exactly one timeline');
 if(timelines.some(t=>t!==selected[0]&&t.root.attributes.name.toLowerCase()===oldName.toLowerCase()))throw Error('Old track name conflicts with another timeline');
 if(timelines.some(t=>t!==selected[0]&&t.root.attributes.name.toLowerCase()===newName.toLowerCase()))throw Error('Destination track name already exists');
 const changes=[{name:selected[0].name,modified:apply(selected[0].xml,[changeAttribute(selected[0].xml,selected[0].root,'name',newName)])}];
 let entries=0;
 for(const part of tx.parts.filter(p=>p.name.toLowerCase().endsWith('.skls'))){
  const xml=tx.getPartText(part.name),before=parseSetlist(xml),root=parseXmlSpans(xml),edits=[];
  for(const set of root.children)for(const entry of set.children)if(entry.attributes.track===oldName){edits.push(changeAttribute(xml,entry,'track',newName));entries++;}
  if(edits.length){const modified=apply(xml,edits),expected=before.map(s=>({...s,tracks:s.tracks.map(t=>t===oldName?newName:t)}));if(JSON.stringify(parseSetlist(modified))!==JSON.stringify(expected))throw Error('Set list readback failed');changes.push({name:part.name,modified});}
 }
 for(const part of tx.parts.filter(p=>/\.(?:skf|sktl|sksc|skls|skpr|skcp)$/i.test(p.name))){
  const xml=tx.getPartText(part.name);
  parseXmlSpans(xml);
  checkReferences(xml,part.name,oldName,{timeline:part.name===selected[0].name,setlist:part.name.toLowerCase().endsWith('.skls')});
 }
 const check=parseXmlSpans(changes[0].modified);if(check.name!=='sktimeline'||check.attributes.name!==newName||check.attributes.version!=='1')throw Error('Timeline readback failed');
 for(const c of changes)tx.setPartText(c.name,c.modified);
 if((await inspectShow({file:source})).sha256!==sha256)throw Error('Source changed since inspection');
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-rename-'});
 return {destination,sha256:committed.sha256,part:selected[0].name,oldName,newName,entries,...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{}),note:'Offline copy only. Literal references in supported XML parts were checked; binary, external and computed references and ShowKontrol acceptance are not checked.'};
}
