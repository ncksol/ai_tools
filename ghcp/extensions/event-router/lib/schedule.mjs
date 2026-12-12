export function calendar(s){
  const f=new Intl.DateTimeFormat('en-GB',{...(s.timezone?{timeZone:s.timezone}:{}),hourCycle:'h23',weekday:'short',hour:'2-digit',minute:'2-digit'});
  const days=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const open=t=>{const p=Object.fromEntries(f.formatToParts(t).map(x=>[x.type,x.value])),hm=p.hour+':'+p.minute;
    return s.workingDays.includes(days.indexOf(p.weekday)+1)&&hm>=s.start&&hm<s.end;};
  // A one-day window can fall inside a DST gap, so the next real opening may be two weeks away.
  let cached=0;function next(t){if(open(t))return t;if(cached>t&&cached-t<=15*86400000)return cached;
    for(let n=(Math.floor(t/60000)+1)*60000;n<t+16*86400000;n+=60000)if(open(n))return cached=n;throw Error('no-window');}
  return {open,next};
}
export const urgent=(e,s)=>s.urgent.some(m=>(!m.source||m.source===e.source)&&(!m.kind||m.kind===e.kind))&&(e.source!=='webhook'||e.urgent);
