export function tools(get){return [
  {name:'event_router_status',description:'Read local router health and optional dry-run examples',skipPermission:true,
    parameters:{type:'object',properties:{verbose:{type:'boolean'}},additionalProperties:false},handler:({verbose=false}={})=>JSON.stringify(get().status(verbose))},
  {name:'event_router_flush',description:'Return eligible pending triggers inline without starting a turn',skipPermission:true,
    parameters:{type:'object',properties:{includeOffHours:{type:'boolean'}},additionalProperties:false},handler:({includeOffHours=true}={})=>get().flush(includeOffHours)}
];}
