export const deadline=(first,last,{quietMs,maxMs})=>Math.min(first+maxMs,last+quietMs);
