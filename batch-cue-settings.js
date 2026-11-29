import path from 'node:path';
import {openShowTransaction} from './xml-copy.js';
import {editCueGraphSettingInTx} from './timeline.js';

// Publish atomically once after every setting edit succeeds in memory.
export async function editCueGraphSettingsShowCopy({source,destination,sha256,settings}){
 if(!path.isAbsolute(source)||!path.isAbsolute(destination)||path.resolve(source)===path.resolve(destination))throw Error('Source and destination must be different absolute paths');
 if(!Array.isArray(settings)||settings.length<1||settings.length>100)throw Error('Provide between 1 and 100 settings');
 for(const item of settings){
  if(!item||typeof item.name!=='string'||!item.name||typeof item.cueId!=='string'||!item.cueId||typeof item.nodeId!=='string'||!item.nodeId||typeof item.key!=='string'||!item.key||typeof item.value!=='string')throw Error('Each setting requires a timeline name, cue ID, node ID, key and string value');
 }
 const tx=await openShowTransaction({source,sha256});
 for(const {name,cueId,nodeId,key,value} of settings){
  editCueGraphSettingInTx(tx,{name,cueId,nodeId,key,value});
 }
 const committed=await tx.commit({destination,tempPrefix:'.showkontrol-settings-'});
 return {destination,sha256:committed.sha256,settings:settings.map(({name,cueId,nodeId,key,value})=>({name,cueId,nodeId,key,value})),...(committed.cleanupWarning?{cleanupWarning:committed.cleanupWarning}:{}),note:'Changed existing cue graph settings in an offline show copy. Value semantics and ShowKontrol acceptance are not validated.'};
}
