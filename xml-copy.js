import {open,writeFile,mkdtemp,link,rm} from 'node:fs/promises';
import {constants} from 'node:fs';
import {SaxesParser} from 'saxes';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseXmlSpans} from './xml-spans.js';
const DEFAULT_MAX_BYTES=128*1024*1024;
function maxBytes(){
 const value=process.env.SHOWKONTROL_OFFLINE_MAX_BYTES;
 if(value===undefined)return DEFAULT_MAX_BYTES;
 if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<1)throw Error('Invalid SHOWKONTROL_OFFLINE_MAX_BYTES');
 return Number(value);
}
function checkSize(size,limit,kind){if(size>limit)throw Error(`${kind} exceeds offline size limit of ${limit} bytes`);}
function validate(xml) {
 if (/<!DOCTYPE/i.test(xml)) throw Error('DOCTYPE is not supported');
 const parser=new SaxesParser(); parser.write(xml).close();
}
async function loadRaw(file) {
 if (!path.isAbsolute(file)) throw Error('Use an absolute source path');
 const limit=maxBytes(),handle=await open(file,constants.O_RDONLY|constants.O_NONBLOCK);let data;
 try{
  const info=await handle.stat();if(!info.isFile())throw Error('XML source must be a regular file');
  checkSize(info.size,limit,'XML file');
  const chunks=[];let total=0;
  while(total<=limit){
   const buffer=Buffer.allocUnsafe(Math.min(64*1024,limit-total+1));
   const {bytesRead}=await handle.read(buffer,0,buffer.length,null);if(!bytesRead)break;
   total+=bytesRead;checkSize(total,limit,'XML file');chunks.push(buffer.subarray(0,bytesRead));
  }
  data=Buffer.concat(chunks,total);
 }finally{await handle.close();}
 const xml=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data);
 if(/<!DOCTYPE/i.test(xml))throw Error('DOCTYPE is not supported');
 return {xml,sha256:createHash('sha256').update(data).digest('hex')};
}
async function load(file) {
 const loaded=await loadRaw(file);validate(loaded.xml);return loaded;
}
export async function inspectXml({file}) {
 const {xml,sha256}=await load(file);
 return {file,sha256,xml};
}
export async function editXmlCopy({source,destination,sha256,edits}) {
 if(!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Destination must be a different absolute path');
 let {xml,sha256:actualSha256}=await load(source);
 if(actualSha256!==sha256)throw Error('Source changed since inspection');
 for(const {find,replace} of edits){
  if(!find)throw Error('Search text cannot be empty');
  const pos=xml.indexOf(find);if(pos<0||xml.indexOf(find,pos+1)>=0)throw Error('Each search text must occur exactly once');
  xml=xml.slice(0,pos)+replace+xml.slice(pos+find.length);
 }
 checkSize(Buffer.byteLength(xml),maxBytes(),'XML output');
 validate(xml);await writeFile(destination,xml,{encoding:'utf8',flag:'wx'});
 return {destination,sha256:createHash('sha256').update(xml).digest('hex'),edits:edits.length,note:'XML syntax checked; ShowKontrol compatibility has not been checked.'};
}
function parts(xml) {
 const root=parseXmlSpans(xml);if(root.name!=='skshow')throw Error('Not a supported skshow wrapper');
 const out=[];
 for(const node of root.children.filter(child=>child.name==='part')){
  const {name,md5}=node.attributes;
  if(typeof name!=='string'||/[&<>]/.test(name)||typeof md5!=='string'||!/^[a-fA-F0-9]{32}$/.test(md5))throw Error('Unsupported part attributes');
  const content=xml.slice(node.openEnd,node.closeStart);
  if(node.selfClosing||node.children.length||!/^[A-Za-z0-9+/=\s]*$/.test(content))throw Error('Unsupported part encoding or structure');
  const encoded=content.replace(/\s/g,'');const bytes=Buffer.from(encoded,'base64');
  if(bytes.toString('base64')!==encoded)throw Error(`Invalid base64 in ${name}`);
  const actual=createHash('md5').update(bytes).digest('hex');
  out.push({name,md5,valid:actual===md5.toLowerCase(),bytes,start:node.start,end:node.end,attrs:xml.slice(node.start+5,node.openEnd-1)});
 }
 return out;
}
export async function readShowSnapshot({file}) {
 const {xml,sha256}=await loadRaw(file);const entries=parts(xml);
 if(!entries.length)throw Error('Not a supported skshow wrapper');
 return {file,sha256,parts:entries.map(({name,md5,valid,bytes})=>({name,md5,valid,bytes}))};
}
export async function inspectShow({file}) {
 const snapshot=await readShowSnapshot({file});
 return {file,sha256:snapshot.sha256,parts:snapshot.parts.map(({name,md5,valid,bytes})=>({name,md5,valid,size:bytes.length}))};
}
export function readSnapshotPart({snapshot,name}) {
 const found=snapshot.parts.filter(p=>p.name===name);
 if(found.length!==1)throw Error('Part name must match exactly one part');
 if(!found[0].valid)throw Error('Part MD5 mismatch');
 if(found[0].textCache!==undefined)return {name,md5:found[0].md5,text:found[0].textCache};
 let text;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(found[0].bytes)}catch{throw Error('Part is not UTF-8 text')}
 return {name,md5:found[0].md5,text};
}
export async function readShowPart({file,name}) {
 return readSnapshotPart({snapshot:await readShowSnapshot({file}),name});
}

// Parse XML attributes by exact sticky tokenization so an attribute value containing `md5="..."`
// cannot be matched or corrupted when updating the real `md5` attribute.
export function replacePartChecksum(attrs,md5,name){
 const attr=/\s+([^\s=/>"']+)\s*=\s*(["'])([\s\S]*?)\2/y;
 let pos=0,md5Span=null;
 while(pos<attrs.length){
  if(/^\s*$/.test(attrs.slice(pos)))break;
  attr.lastIndex=pos;
  const m=attr.exec(attrs);
  if(!m)throw Error('Unsupported part checksum serialization');
  if(m[1]==='md5'){
   if(md5Span||!/^[a-fA-F0-9]{32}$/.test(m[3]))throw Error('Unsupported part checksum serialization');
   const valStart=pos+m[0].indexOf(m[2])+1;
   md5Span={start:valStart,end:valStart+m[3].length};
  }
  pos=attr.lastIndex;
 }
 if(!md5Span)throw Error('Unsupported part checksum serialization');
 const changed=attrs.slice(0,md5Span.start)+md5+attrs.slice(md5Span.end);
 let beforeAttrs,afterAttrs;
 const p1=new SaxesParser();p1.on('opentag',tag=>{beforeAttrs=tag.attributes});p1.write(`<part${attrs}/>`).close();
 const p2=new SaxesParser();p2.on('opentag',tag=>{afterAttrs=tag.attributes});p2.write(`<part${changed}/>`).close();
 if(!beforeAttrs||!afterAttrs||afterAttrs.md5!==md5||afterAttrs.name!==name)throw Error('Unsupported part checksum serialization');
 const beforeKeys=Object.keys(beforeAttrs),afterKeys=Object.keys(afterAttrs);
 if(beforeKeys.length!==afterKeys.length||beforeKeys.some(k=>k!=='md5'&&beforeAttrs[k]!==afterAttrs[k]))throw Error('Unsupported part checksum serialization');
 return changed;
}

export async function editShowPart({source,destination,sha256,name,edits}) {
 if(!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Destination must be a different absolute path');
 const {xml,sha256:actualSha256}=await load(source);
 if(actualSha256!==sha256)throw Error('Source changed since inspection');
 const all=parts(xml);if(!all.every(p=>p.valid))throw Error('A part MD5 does not match');
 const found=all.filter(p=>p.name===name);if(found.length!==1)throw Error('Part name must match exactly one part');const part=found[0];
 let text;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(part.bytes)}catch{throw Error('Part is not UTF-8 text')}
 validate(text);
 for(const {find,replace} of edits){if(!find)throw Error('Search text cannot be empty');let at=text.indexOf(find);if(at<0||text.indexOf(find,at+1)>=0)throw Error('Each search text must occur exactly once');text=text.slice(0,at)+replace+text.slice(at+find.length)}
 validate(text);const bytes=Buffer.from(text,'utf8');const md5=createHash('md5').update(bytes).digest('hex');
 const attrs=replacePartChecksum(part.attrs,md5,name);
 const replacement=`<part${attrs}>${bytes.toString('base64')}</part>`;const output=xml.slice(0,part.start)+replacement+xml.slice(part.end);validate(output);
 checkSize(Buffer.byteLength(output),maxBytes(),'XML output');
 await writeFile(destination,output,{encoding:'utf8',flag:'wx'});
 // sha256 is the written show's checksum, so the next copy tool can take it without another inspection.
 return {destination,sha256:createHash('sha256').update(output).digest('hex'),name,md5,note:'Part and wrapper syntax checked; ShowKontrol compatibility has not been checked.'};
}

export async function addShowPart({source,destination,sha256,name,text}) {
 if(!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Destination must be a different absolute path');
 if(!/^content\/[A-Za-z0-9_-]+\.sktl$/.test(name))throw Error('Unsupported timeline part name');
 const {xml,sha256:actualSha256}=await load(source);if(actualSha256!==sha256)throw Error('Source changed since inspection');
 const entries=parts(xml);if(!entries.length||!entries.every(p=>p.valid))throw Error('Missing parts or a part MD5 does not match');
 if(entries.some(p=>p.name.toLowerCase()===name.toLowerCase()))throw Error('Part name already exists');
 validate(text);const bytes=Buffer.from(text,'utf8');const md5=createHash('md5').update(bytes).digest('hex');
 const closings=[...xml.matchAll(/<\/skshow\s*>/g)];if(closings.length!==1||!/^\s*$/.test(xml.slice(closings[0].index+closings[0][0].length)))throw Error('Unsupported show wrapper');
 const patch=entries.find(p=>p.name==='patch.skf');
 if(!patch)throw Error('Show has no patch.skf part');
 const at=patch.start;const entry=`<part name="${name}" md5="${md5}">${bytes.toString('base64')}</part>`;
 const output=xml.slice(0,at)+entry+xml.slice(at);validate(output);
 checkSize(Buffer.byteLength(output),maxBytes(),'XML output');
 await writeFile(destination,output,{encoding:'utf8',flag:'wx'});return {destination,sha256:createHash('sha256').update(output).digest('hex'),name,md5};
}

// Transactional in-memory show mutator: decodes the .skshow once, mutates parts in RAM,
// leaves untouched parts byte-identical in the original wrapper, validates/hashes/encodes
// only touched parts once, and publishes atomically once via hard link.
export async function openShowTransaction({source,sha256}){
 const {xml,sha256:actualSha256}=await loadRaw(source);
 if(typeof sha256!=='string'||actualSha256!==sha256)throw Error('Source changed since inspection');
 const entries=parts(xml);
 if(!entries.length)throw Error('Not a supported skshow wrapper');
 if(!entries.every(p=>p.valid))throw Error('A part MD5 does not match');
 const records=entries.map(e=>({...e,dirty:false,added:false,textCache:undefined}));
 let dirty=false,maxNodeId=null,patchRouterIndex=null;
 // Bounded LRU cache for extracted donor XML text only (never retains unrelated/binary donor parts).
 const MAX_DONOR_CACHE_BYTES=16*1024*1024;
 const donorTextCache=new Map();
 let donorCacheBytes=0;
 const cacheGet=key=>{
  if(!donorTextCache.has(key))return undefined;
  const entry=donorTextCache.get(key);
  donorTextCache.delete(key);
  donorTextCache.set(key,entry);
  return entry.text;
 };
 const cacheSet=(key,text)=>{
  const bytes=Buffer.byteLength(text,'utf8');
  if(bytes>MAX_DONOR_CACHE_BYTES)return;
  if(donorTextCache.has(key)){donorCacheBytes-=donorTextCache.get(key).bytes;donorTextCache.delete(key);}
  while(donorCacheBytes+bytes>MAX_DONOR_CACHE_BYTES&&donorTextCache.size){
   const [oldestKey,oldest]=donorTextCache.entries().next().value;
   donorTextCache.delete(oldestKey);
   donorCacheBytes-=oldest.bytes;
  }
  donorTextCache.set(key,{text,bytes});
  donorCacheBytes+=bytes;
 };

 const findUnique=name=>{
  const found=records.filter(p=>p.name===name);
  if(found.length!==1)throw Error('Part name must match exactly one part');
  return found[0];
 };
 const getPartText=name=>{
  const rec=findUnique(name);
  if(rec.textCache!==undefined)return rec.textCache;
  let text;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(rec.bytes);}catch{throw Error('Part is not UTF-8 text');}
  rec.textCache=text;
  return text;
 };
 const setPartText=(name,newText)=>{
  const rec=findUnique(name);
  // Ensure existing part was readable UTF-8 before mutation, matching editShowPart.
  if(rec.textCache===undefined)getPartText(name);
  rec.textCache=newText;rec.md5=null;rec.bytes=null;rec.dirty=true;dirty=true;
  if(name==='patch.skf')patchRouterIndex=null;
 };
 const addPartText=(name,newText)=>{
  if(!/^content\/[A-Za-z0-9_-]+\.sktl$/.test(name))throw Error('Unsupported timeline part name');
  if(records.some(p=>p.name.toLowerCase()===name.toLowerCase()))throw Error('Part name already exists');
  const closings=[...xml.matchAll(/<\/skshow\s*>/g)];
  if(closings.length!==1||!/^\s*$/.test(xml.slice(closings[0].index+closings[0][0].length)))throw Error('Unsupported show wrapper');
  if(!records.some(p=>p.name==='patch.skf'))throw Error('Show has no patch.skf part');
  validate(newText);
  records.push({name,md5:null,valid:true,bytes:null,start:null,end:null,attrs:null,dirty:true,added:true,textCache:newText});
  dirty=true;
 };
 const snapshotView=()=>({
  file:source,
  sha256:dirty?null:actualSha256,
  parts:records.map(r=>({
   name:r.name,
   valid:r.valid,
   md5:r.dirty&&r.textCache!==undefined?(r.md5??=createHash('md5').update(Buffer.from(r.textCache,'utf8')).digest('hex')):r.md5,
   get bytes(){return r.dirty&&r.textCache!==undefined?Buffer.from(r.textCache,'utf8'):r.bytes;},
   textCache:r.textCache
  }))
 });
 const getMaxNodeId=()=>{
  if(maxNodeId!==null)return maxNodeId;
  let max=0;
  for(const rec of records){
   if(!/\.(?:skf|sktl|sksc|skpr)$/i.test(rec.name))continue;
   const txt=getPartText(rec.name);
   const p=new SaxesParser();
   p.on('opentag',tag=>{
    if(tag.name==='node'&&/^n\d+$/.test(tag.attributes.id||'')){
     const n=Number(tag.attributes.id.slice(1));
     if(!Number.isSafeInteger(n)||n>1000000000)throw Error('Node ID exceeds supported range');
     if(n>max)max=n;
    }
   });
   p.write(txt).close();
  }
  maxNodeId=max;
  return maxNodeId;
 };
 const bumpMaxNodeId=n=>{if(maxNodeId!==null&&n>maxNodeId)maxNodeId=n;};
 const invalidateMaxNodeId=()=>{maxNodeId=null;};
 const getDonorShowPart=async(file,expectedSha256,partName)=>{
  const key=`show\0${file}\0${expectedSha256}\0${partName}`;
  const cached=cacheGet(key);
  if(cached!==undefined)return cached;
  const snap=await readShowSnapshot({file});
  if(snap.sha256!==expectedSha256)throw Error('Template changed since inspection');
  if(!snap.parts.every(p=>p.valid))throw Error('A template part MD5 does not match');
  const text=readSnapshotPart({snapshot:snap,name:partName}).text;
  cacheSet(key,text);
  return text;
 };
 const getDonorXml=async(file,expectedSha256)=>{
  const key=`xml\0${file}\0${expectedSha256}`;
  const cached=cacheGet(key);
  if(cached!==undefined)return {xml:cached,sha256:expectedSha256};
  const info=await load(file);
  if(info.sha256!==expectedSha256)throw Error('Template changed since inspection');
  cacheSet(key,info.xml);
  return info;
 };
 const serialize=()=>{
  const replacements=[];
  const addedXmlParts=[];
  for(const rec of records){
   if(!rec.dirty)continue;
   validate(rec.textCache);
   const bytes=Buffer.from(rec.textCache,'utf8');
   const md5=createHash('md5').update(bytes).digest('hex');
   rec.bytes=bytes;rec.md5=md5;
   if(rec.added){
    addedXmlParts.push(`<part name="${rec.name}" md5="${md5}">${bytes.toString('base64')}</part>`);
   }else{
    const attrs=replacePartChecksum(rec.attrs,md5,rec.name);
    replacements.push({start:rec.start,end:rec.end,text:`<part${attrs}>${bytes.toString('base64')}</part>`,isPatch:rec.name==='patch.skf'});
   }
  }
  let output=xml;
  if(addedXmlParts.length){
   const addedText=addedXmlParts.join('');
   const patch=records.find(p=>p.name==='patch.skf');
   if(!patch)throw Error('Show has no patch.skf part');
   const patchRepl=replacements.find(r=>r.isPatch);
   if(patchRepl)patchRepl.text=addedText+patchRepl.text;
   else replacements.push({start:patch.start,end:patch.start,text:addedText});
  }
  for(const r of replacements.sort((a,b)=>b.start-a.start)){
   output=output.slice(0,r.start)+r.text+output.slice(r.end);
  }
  validate(output);
  checkSize(Buffer.byteLength(output),maxBytes(),'XML output');
  const finalSha256=createHash('sha256').update(output).digest('hex');
  return {output,sha256:finalSha256};
 };
 const commit=async({destination,tempPrefix='.showkontrol-tx-'})=>{
  const {output,sha256:finalSha256}=serialize();
  const dir=await mkdtemp(path.join(path.dirname(destination),tempPrefix));
  const staged=path.join(dir,'out.skshow');
  let published=false,cleanupWarning;
  try{
   await writeFile(staged,output,{encoding:'utf8',flag:'wx'});
   await link(staged,destination);
   published=true;
  }finally{
   try{await rm(dir,{recursive:true,force:true});}
   catch(error){if(!published)throw error;cleanupWarning=`Published copy is valid, but temporary directory cleanup failed: ${dir}: ${error.message}`;}
  }
  return {destination,sha256:finalSha256,...(cleanupWarning?{cleanupWarning}:{})};
 };

 return {
  source,
  initialSha256:actualSha256,
  wrapperXml:xml,
  parts:records,
  get isDirty(){return dirty;},
  get patchRouterIndex(){return patchRouterIndex;},
  set patchRouterIndex(v){patchRouterIndex=v;},
  getPartText,
  setPartText,
  addPartText,
  snapshotView,
  getMaxNodeId,
  bumpMaxNodeId,
  invalidateMaxNodeId,
  getDonorShowPart,
  getDonorXml,
  serialize,
  commit
 };
}

// A part whose last path segment reads as media.map makes it unclear which part a new media.map would join.
const similarMediaMapPart=names=>names.find(n=>n!=='media.map'&&n.split(/[\\/]/).at(-1).trim().normalize('NFKC').toLowerCase()==='media.map');
// Replace or add the media.map part. Every other part must stay byte-identical.
export async function writeShowMediaMapCopy({source,destination,sha256,text}) {
 if(!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Destination must be a different absolute path');
 const {xml,sha256:actual}=await load(source);if(actual!==sha256)throw Error('Source changed since inspection');
 const entries=parts(xml),root=parseXmlSpans(xml),name='media.map';
 if(!entries.length||!entries.every(p=>p.valid))throw Error('Missing parts or a part MD5 does not match');
 const found=entries.filter(p=>p.name===name);if(found.length>1)throw Error('Duplicate media.map parts');
 if(!found.length){const similar=similarMediaMapPart(entries.map(p=>p.name));if(similar!==undefined)throw Error(`Cannot create media.map: part ${JSON.stringify(similar)} has a similar name, so which part holds the map would be ambiguous`);}
 if(entries.some(p=>p.name!==name&&p.name.toLowerCase()===name))throw Error('media.map part name is not canonical');
 const existing=found[0],bytes=Buffer.from(text,'utf8'),md5=createHash('md5').update(bytes).digest('hex');
 if(root.selfClosing)throw Error('Unsupported show wrapper');
 const entry=`<part${existing?replacePartChecksum(existing.attrs,md5,name):` name="${name}" md5="${md5}"`}>${bytes.toString('base64')}</part>`;
 const output=existing?xml.slice(0,existing.start)+entry+xml.slice(existing.end):xml.slice(0,root.closeStart)+entry+xml.slice(root.closeStart);
 validate(output);checkSize(Buffer.byteLength(output),maxBytes(),'XML output');
 const roundtrip=parts(output),written=roundtrip.filter(p=>p.name===name);
 if(!roundtrip.every(p=>p.valid)||roundtrip.length!==entries.length+(existing?0:1)||written.length!==1||!written[0].bytes.equals(bytes))throw Error('media.map roundtrip verification failed');
 const before=entries.filter(p=>p!==existing),after=roundtrip.filter(p=>p.name!==name);
 if(before.length!==after.length||before.some((p,i)=>p.name!==after[i].name||!p.bytes.equals(after[i].bytes)))throw Error('Unrelated part changed');
 await writeFile(destination,output,{encoding:'utf8',flag:'wx'});
 return {destination,sha256:createHash('sha256').update(output).digest('hex'),md5,added:!existing};
}

// Build a Program replacement while retaining the original wrapper and unrelated parts.
export async function prepareShowProgram({file,bytes,replaceExisting=false}) {
 const {xml,sha256}=await load(file), entries=parts(xml), root=parseXmlSpans(xml);
 if(!entries.length||!entries.every(p=>p.valid))throw Error('Missing parts or a part MD5 does not match');
 const names=new Set();for(const entry of entries){const key=entry.name.toLowerCase();if(names.has(key))throw Error('Duplicate part name');names.add(key);}
 const name='content/Program.skpr', existing=entries.find(p=>p.name.toLowerCase()===name.toLowerCase());
 if(existing&&existing.name!==name)throw Error('Program part name is not canonical');
 if(bytes===undefined)return {sha256,bytes:existing?.bytes};
 if(existing&&!replaceExisting)throw Error('Program part already exists; set replaceExisting to true');
 const md5=createHash('md5').update(bytes).digest('hex');
 const attrs=existing?replacePartChecksum(existing.attrs,md5,name):` name="${name}" md5="${md5}"`;
 const entry=`<part${attrs}>${bytes.toString('base64')}</part>`;
 if(root.selfClosing)throw Error('Unsupported show wrapper');
 const output=existing?xml.slice(0,existing.start)+entry+xml.slice(existing.end):xml.slice(0,root.closeStart)+entry+xml.slice(root.closeStart);
 validate(output);checkSize(Buffer.byteLength(output),maxBytes(),'XML output');
 const roundtrip=parts(output);if(!roundtrip.every(p=>p.valid)||roundtrip.length!==entries.length+(existing?0:1))throw Error('Program roundtrip verification failed');
 const actual=roundtrip.find(p=>p.name===name);if(!actual||!actual.bytes.equals(bytes))throw Error('Program roundtrip verification failed');
 for(const old of entries.filter(p=>p!==existing)){const next=roundtrip.find(p=>p.name===old.name);if(!next||next.md5!==old.md5||!next.bytes.equals(old.bytes))throw Error('Unrelated part changed');}
 return {sha256,output,md5};
}
