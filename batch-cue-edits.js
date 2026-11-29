import path from 'node:path';
import {openShowTransaction} from './xml-copy.js';
import {editTimelineCueInTx} from './timeline.js';

// Apply every ordered edit in memory and commit atomically once.
export async function editShowTimelineCuesCopy({source,destination,sha256,edits}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 if(!Array.isArray(edits)||edits.length<1||edits.length>100)throw Error('Provide between 1 and 100 edits');
 if(edits.some(e=>!e||typeof e.name!=='string'))throw Error('Each edit requires a timeline part name');
 const tx=await openShowTransaction({source,sha256});
 for(const {name,cueId,layer,startMs,lengthMs,label} of edits){
  editTimelineCueInTx(tx,{name,cueId,layer,startMs,lengthMs,label});
 }
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-cue-edits-'});
 return {destination,sha256:committed.sha256,edits,...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{}),note:'Cue fields changed in an offline show copy; existing graphs were preserved. Validate in ShowKontrol.'};
}
