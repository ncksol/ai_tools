import {fileURLToPath} from 'node:url';
const missing=(e,name)=>e?.code==='ERR_MODULE_NOT_FOUND'&&
  String(e.message).includes(`Cannot find package '${name}' imported from ${fileURLToPath(import.meta.url)}`);
// Only a missing package falls back; a broken installed SDK must surface its own error.
export async function loadSdk(){
  try{return await import('@microsoft/copilot-sdk/extension');}
  catch(e){if(!missing(e,'@microsoft/copilot-sdk'))throw e;}
  try{return await import('@github/copilot-sdk/extension');}
  catch(e){if(!missing(e,'@github/copilot-sdk'))throw e;
    throw Object.assign(Error('copilot-sdk-missing: neither @microsoft/copilot-sdk nor @github/copilot-sdk is available to this extension'),{code:'copilot-sdk-missing'});}
}
