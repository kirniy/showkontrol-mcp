import path from 'node:path';
import {openShowTransaction} from './xml-copy.js';
import {addCuesToTimelineXml} from './timeline.js';

// All cues mutate in memory on one decoded snapshot and commit atomically once.
export async function addShowTimelineCuesCopy({source,destination,sha256,cues}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 if(!Array.isArray(cues)||cues.length<1||cues.length>100)throw Error('Provide between 1 and 100 cues');
 if(cues.some(c=>!c||typeof c.name!=='string'))throw Error('Each cue requires a timeline part name');
 if(cues.some(c=>!c.name.toLowerCase().endsWith('.sktl')))throw Error('Select a .sktl part');
 const tx=await openShowTransaction({source,sha256});
 const byPart=new Map();
 for(let i=0;i<cues.length;i++){
  const cue=cues[i];
  if(!byPart.has(cue.name))byPart.set(cue.name,[]);
  byPart.get(cue.name).push({index:i,cue});
 }
 const added=new Array(cues.length);
 for(const [name,entries] of byPart){
  const xml=tx.getPartText(name);
  const {added:created,modified}=addCuesToTimelineXml(xml,entries.map(e=>e.cue));
  tx.setPartText(name,modified);
  for(let j=0;j<entries.length;j++){
   const {index,cue}=entries[j];
   added[index]={name,id:created[j].id,layer:cue.layer,startMs:cue.startMs,lengthMs:cue.lengthMs,label:cue.label};
  }
 }
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-cues-'});
 return {destination,sha256:committed.sha256,cues:added,...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{}),note:'Simple cues were added to an offline show copy. No action graphs were created; validate in ShowKontrol.'};
}
