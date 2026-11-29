import path from 'node:path';
import {openShowTransaction} from './xml-copy.js';
import {copyCueGraphInTx} from './timeline.js';

export async function copyCueGraphsInShow({source,destination,sha256,copies}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 if(!Array.isArray(copies)||copies.length<1||copies.length>100)throw Error('Provide between 1 and 100 graph copies');
 for(const item of copies){
  if(!item||typeof item.name!=='string'||(item.sourceName!==undefined&&typeof item.sourceName!=='string')||typeof item.sourceCueId!=='string'||!item.sourceCueId||typeof item.targetCueId!=='string'||!item.targetCueId)throw Error('Each copy requires a target timeline name and cue IDs');
  if((item.template===undefined)!==(item.templateSha256===undefined))throw Error('Provide both template and templateSha256');
 }
 const tx=await openShowTransaction({source,sha256});
 const created=[],warnings=[];
 for(const item of copies){
  const {name,sourceName=name,sourceCueId,targetCueId,template,templateSha256,allowOpaqueNodeText}=item;
  const copied=await copyCueGraphInTx(tx,{name,sourceName,sourceCueId,targetCueId,template,templateSha256,allowOpaqueNodeText});
  warnings.push(...copied.warnings);
  created.push({name,sourceName,sourceCueId,targetCueId,idMap:copied.idMap,...(template===undefined?{}:{template,templateSha256})});
 }
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-graphs-'});
 return {destination,sha256:committed.sha256,copies:created,warnings,...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{}),note:'Copied supported cue graphs into an offline show copy. ShowKontrol compatibility is not validated.'};
}
