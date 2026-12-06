import { sampleFirstPour, POUR_STREAM_BREAK, POUR_STREAM_ONSET } from './first-pour.js';

const tau = 2*Math.PI;
const wrap = u => u - Math.floor(u);
const saturate = x => Math.max(0, Math.min(1, x));
const smooth = x => { const s=saturate(x); return s*s*(3-2*s); };

// The brewer's clock starts at pickup. The first parcel of water must reach
// the paper before it can deposit a mark. Use the same flight as the jet.
function firstContact() {
  let arrival=POUR_STREAM_ONSET;
  for (let i=0; i<8; i++) arrival=POUR_STREAM_ONSET+sampleFirstPour(arrival).flight;
  return arrival;
}
export const FIRST_PAPER_CONTACT = firstContact();

// Coordinates follow the sheet itself: u goes around its circumference, h
// from the joined tip to the upper edge. The kettle traces one complete turn
// with a little overlap at the seam of the wet band.
export function paperRinseAim(t, out={}) {
  const turn=1.08*smooth((t-FIRST_PAPER_CONTACT)/(8.67-FIRST_PAPER_CONTACT));
  out.u=wrap(.75-turn);
  out.h=.80+.022*Math.sin(tau*(turn-.08))+.009*Math.sin(2*tau*turn);
  return out;
}

// Each deposit can run down its own side, wick across nearby fibres and
// climb a short distance above the pouring line. Arrival times are attached
// to the material, so the track survives deformation, rewinds and pauses.
const deposits=[];
const samples=Math.ceil((POUR_STREAM_BREAK-FIRST_PAPER_CONTACT)*60);
for (let i=0; i<=samples; i++) {
  const time=FIRST_PAPER_CONTACT+(POUR_STREAM_BREAK-FIRST_PAPER_CONTACT)*i/samples;
  deposits.push({...paperRinseAim(time), time});
}

export function paperRinseArrival(u, h) {
  u=wrap(u); h=saturate(h);
  const circumference=24*h;
  // Runoff is a little faster along some fibres. The term vanishes at the
  // common tip, including its duplicated texture seam vertices.
  const runoff=.78+.15*h*Math.sin(tau*11*u+.8*h)+.08*h*Math.cos(tau*19*u);
  let first=Infinity;
  for (const hit of deposits) {
    if (hit.time>=first) break;
    const du=Math.abs(u-hit.u);
    const side=Math.max(0, Math.min(du,1-du)-.005)*circumference;
    const up=h-hit.h;
    const along=up>0 ? up*(2.4+38*up) : -up*runoff;
    first=Math.min(first,hit.time+Math.sqrt(along*along+side*side));
  }
  return first;
}

export function paperWetAt(time, arrival) {
  return smooth((time-arrival)/.34);
}
