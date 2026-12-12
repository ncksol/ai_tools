import path from 'node:path';import {fileURLToPath} from 'node:url';
import {loadSdk} from './lib/sdk.mjs';import {startRuntime} from './lib/runtime.mjs';import {uuid} from './lib/config.mjs';
import {createAdapter as usernoted} from './adapters/usernoted.mjs';
import {createAdapter as copilotDataDb} from './adapters/copilot-data-db.mjs';
import {createAdapter as github} from './adapters/github-notifications.mjs';
import {createAdapter as ado} from './adapters/ado-prs.mjs';
import {createAdapter as workiqDelta} from './adapters/workiq-delta.mjs';
import {createAdapter as socket} from './adapters/unix-socket.mjs';
export const registry={usernoted,copilotDataDb,github,ado,workiqDelta,socket};
// Start only from an installed copy: <session-state>/<session id>/extensions/event-router/extension.mjs.
export function installedRoot(url){const root=path.dirname(fileURLToPath(url)),owner=path.dirname(path.dirname(root));
  return path.basename(root)==='event-router'&&path.basename(path.dirname(root))==='extensions'&&
    uuid.test(path.basename(owner))&&path.basename(path.dirname(owner))==='session-state';}
if(installedRoot(import.meta.url))await startRuntime({url:import.meta.url,join:async o=>(await loadSdk()).joinSession(o),registry,handleHosts:[]});
